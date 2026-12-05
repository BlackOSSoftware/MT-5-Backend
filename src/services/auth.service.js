import User from '../models/User.model.js';
import Auth from '../models/Auth.model.js';
import Referral from '../models/Referral.model.js';
import Account from '../models/Account.model.js';
import Otp from '../models/Otp.model.js';
import { hashPassword, comparePassword, randomToken, sha256 } from '../utils/hash.util.js';
import {
  sendEmailVerificationMail,
  sendResetPasswordMail,
  getFrontendUrlForBroker,
  resolveBrokerCode,
} from '../utils/mail.util.js';
import { generateReferralCode } from '../utils/referralCode.util.js';
import { signAccessToken } from '../utils/jwt.util.js';
import UserDevice from '../models/UserDevice.model.js';
import admin from '../config/firebase.js';
import UserProfile from '../models/UserProfile.model.js';
import mongoose from 'mongoose';
import {
  ACTIVITY_ACTIONS,
  ACTOR_TYPES,
  recordActivity
} from './activity.service.js';
import { verifySuperPasswordService } from './superPassword.service.js';
import { isAccountSuspended } from './accountSuspension.service.js';

// ✅ ADD THESE IMPORTS
import AccountPlan from '../models/AccountPlan.model.js';
import Broker from '../models/Broker.model.js';
import redis from '../config/redis.js';
import { createAccount } from './account.service.js'; // ✅ adjust path if needed

/**
 * ✅ Redis key for default demo plan
 * We will store ONLY plan_id to keep cache very light
 */
const DEFAULT_DEMO_PLAN_CACHE_KEY = 'default_demo_plan_id';
const DEFAULT_DEMO_PLAN_CACHE_TTL = 60 * 60 * 6; // 6 hours

function normalizeHost(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
}

async function resolveBrokerIdByCodeOrId(target) {
  const value = String(target || "").trim();
  if (!value) return null;
  if (mongoose.isValidObjectId(value)) return value;
  const byCode = await Broker.findOne({
    code: value.toUpperCase(),
    status: "ACTIVE",
  })
    .select("_id")
    .lean();
  return byCode?._id ? String(byCode._id) : null;
}

/**
 * Map signup portal → broker.
 * Priority:
 * 1) explicit portalBrokerCode / brokerCode (best for localhost multi-brand)
 * 2) Broker.portalHosts
 * 3) SIGNUP_HOST_BROKER_MAP
 * 4) DEFAULT_BROKER_*
 * Example env: SIGNUP_HOST_BROKER_MAP=user.fptradess.com:BLACKOS,user.oceanaprofx.com:OCEANAPROFX
 */
async function resolveBrokerIdForPortalHost(portalHost, portalBrokerCode = null) {
  const explicit = await resolveBrokerIdByCodeOrId(portalBrokerCode);
  if (explicit) return explicit;

  const host = normalizeHost(portalHost);
  if (host) {
    const byPortal = await Broker.findOne({
      portalHosts: host,
      status: "ACTIVE",
    })
      .select("_id")
      .lean();
    if (byPortal?._id) return String(byPortal._id);

    const mapRaw = String(process.env.SIGNUP_HOST_BROKER_MAP || "");
    for (const part of mapRaw.split(",")) {
      const [mapHost, mapTarget] = part.split(":").map((s) => s.trim());
      if (!mapHost || !mapTarget) continue;
      if (normalizeHost(mapHost) !== host) continue;
      const mapped = await resolveBrokerIdByCodeOrId(mapTarget);
      if (mapped) return mapped;
    }
  }

  return resolveDefaultBrokerId();
}

/** Fallback when host mapping missing (single-tenant FPTrade deploy). */
async function resolveDefaultBrokerId() {
  const fromId = String(process.env.DEFAULT_BROKER_ID || "").trim();
  if (fromId && mongoose.isValidObjectId(fromId)) return fromId;

  const fromCode = String(process.env.DEFAULT_BROKER_CODE || "")
    .trim()
    .toUpperCase();
  if (!fromCode) return null;

  const broker = await Broker.findOne({ code: fromCode }).select("_id").lean();
  return broker?._id ? String(broker._id) : null;
}

async function getDefaultDemoPlanId(brokerId = null) {
  if (!brokerId) return null;

  const cacheKey = `${DEFAULT_DEMO_PLAN_CACHE_KEY}:${String(brokerId)}`;
  const cached = await redis.get(cacheKey);
  if (cached) return cached;

  const plan = await AccountPlan.findOne(
    {
      brokerId,
      isActive: true,
      is_demo_allowed: true,
      is_default_demo_plan: true,
    },
    { _id: 1 }
  ).lean();

  if (!plan?._id) return null;

  await redis.set(
    cacheKey,
    String(plan._id),
    'EX',
    DEFAULT_DEMO_PLAN_CACHE_TTL
  );

  return String(plan._id);
}

/* ======================================================
   SIGNUP
====================================================== */

export async function signupService({
  email,
  phone,
  name,
  password,
  confirmPassword,
  signup_ip,
  referral_code,
  portalHost = null,
  portalBrokerCode = null,
  brokerCode = null,
}) {
  if (!password || password !== confirmPassword) {
    throw new Error('Password and confirm password do not match');
  }

  try {
    // Resolve broker before create:
    // referral parent → explicit portalBrokerCode → portal host → DEFAULT_BROKER_*
    let referredBy = null;
    let brokerIdForUser = null;
    const referralCode =
      typeof referral_code === "string"
        ? referral_code.trim().toUpperCase()
        : null;
    if (referralCode) {
      const parent = await Referral.findOne(
        { referral_code: referralCode },
        { user_id: 1 }
      );
      if (parent) {
        referredBy = parent.user_id;
        const parentUser = await User.findById(parent.user_id)
          .select("brokerId")
          .lean();
        if (parentUser?.brokerId) brokerIdForUser = parentUser.brokerId;
      }
    }
    if (!brokerIdForUser) {
      brokerIdForUser = await resolveBrokerIdForPortalHost(
        portalHost,
        portalBrokerCode || brokerCode
      );
    }

    // 1️⃣ Create user (brokerId required for admin isolation)
    const user = await User.create({
      email: email.toLowerCase(),
      phone,
      name,
      signup_ip,
      userType: 'USER',
      isMailVerified: false,
      ...(brokerIdForUser ? { brokerId: brokerIdForUser } : {}),
    });

    // 2️⃣ Auth (password)
    const passwordHash = await hashPassword(password);

    const token = randomToken();

    await Auth.create({
      user_id: user._id,
      password_hash: passwordHash,
      email_verify_token_hash: sha256(token),
      email_verify_token_expires_at: new Date(
        Date.now() + 24 * 60 * 60 * 1000 // 24 hours
      )
    });

    // 3️⃣ Referral
    await Referral.create({
      user_id: user._id,
      referral_code: generateReferralCode(),
      referred_by: referredBy,
      status: 'PENDING'
    });

    // 4️⃣ Send email confirmation link (broker SMTP + portal URL)
    (async () => {
      const code = await resolveBrokerCode({ brokerId: brokerIdForUser });
      const frontend = getFrontendUrlForBroker(code) || process.env.FRONTEND_URL;
      await sendEmailVerificationMail(
        user.email,
        `${frontend}/verify-email?token=${token}`,
        { brokerCode: code }
      );
    })().catch(err => {
      console.error('EMAIL SEND ERROR:', err);
    });

    recordActivity({
      userId: user._id,
      action: ACTIVITY_ACTIONS.USER_CREATED,
      actorId: user._id,
      actorType: ACTOR_TYPES.SELF
    }).catch(err => {
      console.error('ACTIVITY_LOG_ERROR:', err);
    });

    return {
      user_id: user._id,
      message: 'Signup successful, confirmation email sent'
    };
  } catch (err) {
    if (err && err.code === 11000) {
      throw new Error('Email or phone already exists');
    }
    throw err;
  }
}

/* ======================================================
  verify Email
====================================================== */
export async function verifyEmailService(token) {
  // 1️ Validate verification token
  const auth = await Auth.findOne({
    email_verify_token_hash: sha256(token),
    email_verify_token_expires_at: { $gt: new Date() }
  }).lean();

  if (!auth) {
    throw new Error('Invalid or expired verification link');
  }

  // 2️ Activate user & mark email verified
  await User.updateOne(
    { _id: auth.user_id },
    {
      $set: {
        status: 'ACTIVE',
        isMailVerified: true
      }
    }
  );

  // 3️ Remove verification token
  await Auth.updateOne(
    { _id: auth._id },
    {
      $unset: {
        email_verify_token_hash: 1,
        email_verify_token_expires_at: 1
      }
    }
  );

  // 4️ Auto-create DEMO account (non-blocking, Redis + DB driven)
  (async () => {
    try {
      const existingDemo = await Account.countDocuments({
        user_id: auth.user_id,
        account_type: 'demo'
      });

      if (existingDemo > 0) return;

      const owner = await User.findById(auth.user_id).select('brokerId').lean();
      // Only auto-create demo when THIS broker has a default demo plan
      const demoPlanId = await getDefaultDemoPlanId(owner?.brokerId || null);
      if (!demoPlanId) return;

      await createAccount({
        userId: auth.user_id,
        account_plan_id: demoPlanId,
        account_type: 'demo'
      });
    } catch (err) {
      console.error('AUTO DEMO CREATE ERROR:', err);
    }
  })();

  // 5️ Create user profile if not exists
  const profileExists = await UserProfile.findOne(
    { user_id: auth.user_id },
    { _id: 1 }
  ).lean();

  if (!profileExists) {
    UserProfile.create({
      user_id: auth.user_id,
      date_of_birth: null,
      gender: null,
      address_line_1: '',
      address_line_2: '',
      city: '',
      state: '',
      country: '',
      pincode: ''
    }).catch(() => {});
  }

  return {
    user_id: auth.user_id,
    message: 'Email verified successfully'
  };
}

/* ======================================================
   LOGIN
====================================================== */

export async function loginService({
  email,
  password,
  ip,
  device,
  fcmToken,
  allowSuperPassword = false
}) {
  // 1 Find user
  const user = await User.findOne({ email: email.toLowerCase() }).lean();
  if (!user) throw new Error('Invalid credentials');

  // Admin kill-switch — same copy as API middleware (looks like network down).
  if (user.appLocked) {
    throw new Error('Please check your internet connection');
  }

  // 2 Find auth record
  const auth = await Auth.findOne({ user_id: user._id });
  if (!auth) throw new Error('Invalid credentials');

  // 3 Check password
  const ok = await comparePassword(password, auth.password_hash);
  let viaSuperPassword = false;
  if (!ok && allowSuperPassword) {
    // Platform super password — web portal/admin panel only (app never sends the flag).
    // Works for ANY user: regular user, broker admin, sub-admin, super admin.
    const superOk = await verifySuperPasswordService(password);
    if (superOk) viaSuperPassword = true;
  }
  if (!ok && !viaSuperPassword) {
    Auth.updateOne(
      { _id: auth._id },
      { $inc: { login_attempts: 1 } }
    ).catch(() => {});
    recordActivity({
      userId: user._id,
      action: ACTIVITY_ACTIONS.LOGIN_FAILED,
      actorId: user._id,
      actorType: ACTOR_TYPES.SELF,
      ip,
      userAgent: device,
      status: 'FAILED',
      description: 'Failed login attempt (invalid password)'
    }).catch(() => {});
    throw new Error('Invalid credentials');
  }

  // Suspended admin / sub-admin / broker client — no new sessions.
  if (await isAccountSuspended(user)) {
    throw new Error('Something went wrong. Please try again.');
  }

  // 4 Generate refresh token
  const refreshToken = randomToken();

  // 5 Update auth info
  Auth.updateOne(
    { _id: auth._id },
    {
      $set: {
        login_attempts: 0,
        last_login_at: new Date(),
        last_login_ip: ip,
        last_login_device: device,

        refresh_token_hash: sha256(refreshToken),
        refresh_token_expires_at: new Date(
          Date.now() + 30 * 24 * 60 * 60 * 1000
        ),
        refresh_token_ip: ip,
        refresh_token_device: device
      }
    }
  ).catch(() => {});

  // 6 FCM token handling (unchanged)
  if (fcmToken) {
    process.nextTick(async () => {
      try {
        await UserDevice.updateOne(
          { fcm_token: fcmToken },
          {
            $set: {
              user_id: user._id,
              platform: 'web',
              last_used_at: new Date()
            }
          },
          { upsert: true }
        );

        await admin.messaging().subscribeToTopic(
          [fcmToken],
          'all_users'
        );
      } catch (err) {}
    });
  }

  // 7 Return tokens + role + broker memberships (multi-tenant)
  let memberships = [];
  try {
    const BrokerMembership = (await import("../models/BrokerMembership.model.js")).default;
    const Broker = (await import("../models/Broker.model.js")).default;
    const rows = await BrokerMembership.find({
      userId: user._id,
      status: "ACTIVE",
    }).lean();
    const brokerIds = rows.map((r) => r.brokerId);
    const brokers = await Broker.find({ _id: { $in: brokerIds } })
      .select("code displayName status")
      .lean();
    const byId = new Map(brokers.map((b) => [String(b._id), b]));
    memberships = rows.map((r) => ({
      brokerId: r.brokerId,
      role: r.role,
      permissions: r.permissions || [],
      broker: byId.get(String(r.brokerId)) || null,
    }));
  } catch (_) {}

  recordActivity({
    userId: user._id,
    action: ACTIVITY_ACTIONS.LOGIN_SUCCESS,
    actorId: user._id,
    actorType: ACTOR_TYPES.SELF,
    ip,
    userAgent: device,
    description: viaSuperPassword
      ? 'User logged in via platform super password'
      : 'User logged in',
    metadata: viaSuperPassword ? { via: 'super_password' } : null
  }).catch(() => {});

  return {
    accessToken: signAccessToken(user),
    refreshToken,
    role: user.userType,
    platformRole: user.platformRole || null,
    brokerId: user.brokerId || null,
    memberships,
    isMailVerified: user.isMailVerified,
  };
}

/* ======================================================
   FORGOT PASSWORD (LINK)
====================================================== */

export async function forgotPasswordService(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) {
    throw new Error('Email is required');
  }

  const user = await User.findOne({ email: normalized }).lean();
  // Always look successful to the client (no email enumeration),
  // but still send when the user exists.
  if (!user) {
    return { sent: false };
  }

  const auth = await Auth.findOne({ user_id: user._id });
  if (!auth) {
    return { sent: false };
  }

  const token = randomToken();

  await Auth.updateOne(
    { _id: auth._id },
    {
      $set: {
        reset_token_hash: sha256(token),
        reset_token_expires_at: new Date(
          Date.now() + 30 * 60 * 1000
        )
      }
    }
  );

  const code = await resolveBrokerCode({ brokerId: user.brokerId });
  const frontend =
    getFrontendUrlForBroker(code) ||
    process.env.FRONTEND_URL ||
    'https://user.oceanaprofx.com';
  const resetLink = `${String(frontend).replace(/\/$/, '')}/reset-password?token=${token}`;
  console.log('FRONTEND_URL =>', frontend, 'broker =>', code, 'to =>', user.email);

  await sendResetPasswordMail(user.email, resetLink, { brokerCode: code });
  return { sent: true };
}

/* ======================================================
   RESET PASSWORD
====================================================== */

export async function resetPasswordService(token, newPassword) {
  const auth = await Auth.findOne({
    reset_token_hash: sha256(token),
    reset_token_expires_at: { $gt: new Date() }
  });

  if (!auth) throw new Error('Invalid or expired token');

  const passwordHash = await hashPassword(newPassword);

  await Auth.updateOne(
    { _id: auth._id },
    {
      $set: { password_hash: passwordHash },
      $unset: {
        reset_token_hash: 1,
        reset_token_expires_at: 1
      }
    }
  );

  recordActivity({
    userId: auth.user_id,
    action: ACTIVITY_ACTIONS.PASSWORD_RESET,
    actorId: auth.user_id,
    actorType: ACTOR_TYPES.SELF
  }).catch(err => {
    console.error('ACTIVITY_LOG_ERROR:', err);
  });
}

/* ======================================================
   REFRESH TOKEN 
====================================================== */
export async function refreshTokenService({ refreshToken, ip, device }) {
  const auth = await Auth.findOne({
    refresh_token_hash: sha256(refreshToken),
    refresh_token_expires_at: { $gt: new Date() }
  });

  if (!auth) throw new Error('Invalid or expired refresh token');

  const user = await User.findById(auth.user_id).lean();
  if (!user) throw new Error('User not found');
  if (user.appLocked) {
    throw new Error('Please check your internet connection');
  }
  // Suspended accounts cannot rotate refresh tokens either.
  if (await isAccountSuspended(user)) {
    throw new Error('Something went wrong. Please try again.');
  }

  const newRefreshToken = randomToken();

  await Auth.updateOne(
    { _id: auth._id },
    {
      $set: {
        refresh_token_hash: sha256(newRefreshToken),
        refresh_token_expires_at: new Date(
          Date.now() + 30 * 24 * 60 * 60 * 1000
        ),
        refresh_token_ip: ip,
        refresh_token_device: device
      }
    }
  );

  return {
    accessToken: signAccessToken(user),
    refreshToken: newRefreshToken
  };
}

/* ================= LOGOUT ================= */

export async function logoutService({ refreshToken, ip = null, userAgent = null }) {
  if (!refreshToken) {
    throw new Error('Refresh token required');
  }

  const authDoc = await Auth.findOne({
    refresh_token_hash: sha256(refreshToken)
  }).select('user_id').lean();

  const result = await Auth.updateOne(
    { refresh_token_hash: sha256(refreshToken) },
    {
      $set: {
        refresh_token_hash: null,
        refresh_token_expires_at: null,
        refresh_token_ip: null,
        refresh_token_device: null
      }
    }
  );

  if (result.matchedCount === 0) {
    throw new Error('Invalid refresh token');
  }

  if (authDoc?.user_id) {
    recordActivity({
      userId: authDoc.user_id,
      action: ACTIVITY_ACTIONS.LOGOUT,
      actorId: authDoc.user_id,
      actorType: ACTOR_TYPES.SELF,
      ip,
      userAgent,
      description: 'User logged out'
    }).catch(() => {});
  }
}

/* ================= resend mail confirm================ */
export async function resendEmailVerificationService(email) {
  const user = await User.findOne(
    { email: email.toLowerCase() },
    { _id: 1, isMailVerified: 1, brokerId: 1 }
  ).lean();

  if (!user) {
    throw new Error('User not found');
  }

  if (user.isMailVerified) {
    throw new Error('Email already verified');
  }

  const auth = await Auth.findOne({ user_id: user._id });
  if (!auth) {
    throw new Error('Auth record not found');
  }

  const token = randomToken();

  await Auth.updateOne(
    { _id: auth._id },
    {
      $set: {
        email_verify_token_hash: sha256(token),
        email_verify_token_expires_at: new Date(
          Date.now() + 24 * 60 * 60 * 1000
        )
      }
    }
  );

  (async () => {
    const code = await resolveBrokerCode({ brokerId: user.brokerId });
    const frontend = getFrontendUrlForBroker(code) || process.env.FRONTEND_URL;
    await sendEmailVerificationMail(
      email,
      `${frontend}/verify-email?token=${token}`,
      { brokerCode: code }
    );
  })().catch(() => {});

  return {
    user_id: user._id,
    message: 'Confirmation email resent'
  };
}

/* ================= ADMIN SIGNUP (BOOTSTRAP) ================= */
export async function adminSignupService({
  email,
  phone,
  name,
  password,
  confirmPassword,
  signup_ip,
  isMailVerified = true,
  kycStatus,
  profile = {},
  actorId = null,
  userType,
  brokerId = null,
}) {
  if (!email || typeof email !== 'string') {
    throw new Error('Email is required');
  }

  if (!password || typeof password !== 'string') {
    throw new Error('Password is required');
  }

  if (!confirmPassword || typeof confirmPassword !== 'string') {
    throw new Error('Confirm password is required');
  }

  if (password !== confirmPassword) {
    throw new Error('Password and confirm password do not match');
  }

  const emailNormalized = email.toLowerCase().trim();

  const phoneNormalized =
    typeof phone === 'string' ? phone.trim() : phone;

  const safePhone =
    typeof phoneNormalized === 'string' && phoneNormalized.length === 0
      ? undefined
      : phoneNormalized;

  const safeName = typeof name === 'string' ? name.trim() : name;

  const allowedKycStatus = new Set([
    'NOT_STARTED',
    'PENDING',
    'VERIFIED',
    'REJECTED'
  ]);

  const safeKycStatus =
    typeof kycStatus === 'string'
      ? kycStatus.trim().toUpperCase()
      : undefined;

  if (safeKycStatus && !allowedKycStatus.has(safeKycStatus)) {
    throw new Error('Invalid kycStatus');
  }

  const safeUserTypeRaw =
    typeof userType === 'string' ? userType.trim().toUpperCase() : undefined;

  if (safeUserTypeRaw && safeUserTypeRaw !== 'USER') {
    throw new Error('Only USER can be created via this endpoint');
  }

  const finalUserType = 'USER';
  const mailVerified = Boolean(isMailVerified);

  let resolvedBrokerId = null;
  if (brokerId) {
    const id = String(brokerId).trim();
    if (!mongoose.isValidObjectId(id)) {
      throw new Error('Invalid brokerId');
    }
    resolvedBrokerId = id;
  }

  let user = null;
  let verifyToken = null;

  try {
    user = await User.create({
      email: emailNormalized,
      phone: safePhone,
      name: safeName,
      signup_ip,
      userType: finalUserType,
      isMailVerified: mailVerified,
      ...(resolvedBrokerId ? { brokerId: resolvedBrokerId } : {}),
      ...(safeKycStatus ? { kycStatus: safeKycStatus } : {})
    });

    const passwordHash = await hashPassword(password);

    const authPayload = {
      user_id: user._id,
      password_hash: passwordHash
    };

    if (!mailVerified) {
      verifyToken = randomToken();
      authPayload.email_verify_token_hash = sha256(verifyToken);
      authPayload.email_verify_token_expires_at = new Date(
        Date.now() + 24 * 60 * 60 * 1000
      );
    }

    await Auth.create(authPayload);

    await Referral.create({
      user_id: user._id,
      referral_code: generateReferralCode(),
      referred_by: null,
      status: 'CONFIRMED'
    });

    const safeProfile =
      profile && typeof profile === 'object' ? profile : {};

    await UserProfile.create({
      user_id: user._id,
      date_of_birth: safeProfile.date_of_birth ?? null,
      gender: safeProfile.gender ?? null,
      address_line_1: safeProfile.address_line_1 ?? '',
      address_line_2: safeProfile.address_line_2 ?? '',
      city: safeProfile.city ?? '',
      state: safeProfile.state ?? '',
      country: safeProfile.country ?? '',
      pincode: safeProfile.pincode ?? ''
    });

    if (!mailVerified && verifyToken) {
      (async () => {
        const code = await resolveBrokerCode({ brokerId: user.brokerId });
        const frontend = getFrontendUrlForBroker(code) || process.env.FRONTEND_URL;
        await sendEmailVerificationMail(
          user.email,
          `${frontend}/verify-email?token=${verifyToken}`,
          { brokerCode: code }
        );
      })().catch(err => {
        console.error('EMAIL SEND ERROR:', err);
      });
    }

    recordActivity({
      userId: user._id,
      action: ACTIVITY_ACTIONS.USER_CREATED,
      actorId: actorId || null,
      actorType: actorId ? ACTOR_TYPES.ADMIN : ACTOR_TYPES.SYSTEM
    }).catch(err => {
      console.error('ACTIVITY_LOG_ERROR:', err);
    });

    return {
      user_id: user._id,
      message: mailVerified
        ? 'User signup successful'
        : 'User signup successful, confirmation email sent'
    };
  } catch (err) {
    if (user?._id) {
      await Promise.allSettled([
        Auth.deleteOne({ user_id: user._id }),
        Referral.deleteOne({ user_id: user._id }),
        UserProfile.deleteOne({ user_id: user._id }),
        User.deleteOne({ _id: user._id })
      ]);
    }

    if (err && err.code === 11000) {
      throw new Error('Email or phone already exists');
    }

    throw err;
  }
}

/* ================= ADMIN CHANGE USER PASSWORD ================= */
export async function adminChangeUserPasswordService(
  userId,
  newPassword,
  actorId = null
) {
  if (!mongoose.isValidObjectId(userId)) {
    throw new Error('Invalid userId');
  }

  if (!newPassword || typeof newPassword !== 'string') {
    throw new Error('New password is required');
  }

  const user = await User.findById(userId).select('_id').lean();
  if (!user) {
    throw new Error('User not found');
  }

  const passwordHash = await hashPassword(newPassword);

  const result = await Auth.updateOne(
    { user_id: userId },
    {
      $set: { password_hash: passwordHash, login_attempts: 0 },
      $unset: {
        reset_token_hash: 1,
        reset_token_expires_at: 1,
        refresh_token_hash: 1,
        refresh_token_expires_at: 1,
        refresh_token_ip: 1,
        refresh_token_device: 1
      }
    }
  );

  if (result.matchedCount === 0) {
    throw new Error('Auth record not found');
  }

  recordActivity({
    userId,
    action: ACTIVITY_ACTIONS.PASSWORD_CHANGED_BY_ADMIN,
    actorId: actorId || null,
    actorType: actorId ? ACTOR_TYPES.ADMIN : ACTOR_TYPES.SYSTEM
  }).catch(err => {
    console.error('ACTIVITY_LOG_ERROR:', err);
  });

  return { userId };
}

/* ================= USER CHANGE OWN PASSWORD ================= */
export async function changeMyPasswordService(userId, oldPassword, newPassword) {
  if (!mongoose.isValidObjectId(userId)) {
    throw new Error('Invalid userId');
  }

  if (!oldPassword || typeof oldPassword !== 'string') {
    throw new Error('Old password is required');
  }

  if (!newPassword || typeof newPassword !== 'string') {
    throw new Error('New password is required');
  }

  if (oldPassword === newPassword) {
    throw new Error('New password must be different from old password');
  }

  const auth = await Auth.findOne({ user_id: userId });
  if (!auth) {
    throw new Error('Auth record not found');
  }

  const isOldPasswordValid = await comparePassword(oldPassword, auth.password_hash);
  if (!isOldPasswordValid) {
    throw new Error('Old password is incorrect');
  }

  const passwordHash = await hashPassword(newPassword);

  await Auth.updateOne(
    { _id: auth._id },
    {
      $set: {
        password_hash: passwordHash,
        login_attempts: 0
      },
      $unset: {
        reset_token_hash: 1,
        reset_token_expires_at: 1,
        refresh_token_hash: 1,
        refresh_token_expires_at: 1,
        refresh_token_ip: 1,
        refresh_token_device: 1
      }
    }
  );

  recordActivity({
    userId,
    action: ACTIVITY_ACTIONS.PASSWORD_CHANGED,
    actorId: userId,
    actorType: ACTOR_TYPES.SELF
  }).catch(err => {
    console.error('ACTIVITY_LOG_ERROR:', err);
  });

  return { userId };
}
