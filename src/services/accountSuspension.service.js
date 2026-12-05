import Broker from "../models/Broker.model.js";
import BrokerMembership from "../models/BrokerMembership.model.js";
import Account from "../models/Account.model.js";
import {
  BROKER_STATUS,
  MEMBERSHIP_ROLES,
  MEMBERSHIP_STATUS,
  PLATFORM_ROLES,
} from "../constants/brokerPermissions.js";

/**
 * Central "is this account suspended?" check.
 *
 * Rules:
 * - SuperAdmin is never suspended.
 * - ADMIN: suspended when they have memberships but NONE are ACTIVE,
 *   or every ACTIVE-membership broker is SUSPENDED. Legacy admins
 *   (no memberships) fall back to their user.brokerId broker status.
 * - USER (client): suspended when their brokerId broker is SUSPENDED,
 *   OR when the broker's BROKER_ADMIN memberships exist but NONE are
 *   ACTIVE (covers suspends that happened before the cascade shipped,
 *   or brokers suspended directly). Suspending a broker admin cascades
 *   broker.status = SUSPENDED, so all clients of that broker are
 *   blocked too.
 *
 * Fails OPEN on DB errors — suspension is a soft control and the
 * broker/membership middlewares still enforce admin-panel access.
 */
export async function isAccountSuspended(user, brokerIdHint = null) {
  try {
    if (!user || !user._id) return false;
    if (user.platformRole === PLATFORM_ROLES.SUPER_ADMIN) return false;

    if (user.userType === "ADMIN") {
      const memberships = await BrokerMembership.find({ userId: user._id })
        .select("brokerId status")
        .lean();

      if (memberships.length) {
        const active = memberships.filter(
          (m) => m.status === MEMBERSHIP_STATUS.ACTIVE,
        );
        if (!active.length) return true;

        const brokers = await Broker.find({
          _id: { $in: active.map((m) => m.brokerId) },
        })
          .select("status")
          .lean();
        return (
          brokers.length > 0 &&
          brokers.every((b) => b.status === BROKER_STATUS.SUSPENDED)
        );
      }

      // Legacy admin (pre-membership): broker scope on user doc.
      if (user.brokerId) {
        const broker = await Broker.findById(user.brokerId)
          .select("status")
          .lean();
        return broker?.status === BROKER_STATUS.SUSPENDED;
      }
      return false;
    }

    // Regular client user — broker suspension blocks login.
    // brokerId may live on the user doc OR only on their trading
    // accounts (older signups) — resolve from accounts as fallback.
    let bid = user.brokerId || brokerIdHint || null;
    if (!bid) {
      const acc = await Account.findOne({
        user_id: user._id,
        brokerId: { $ne: null },
      })
        .select("brokerId")
        .lean();
      bid = acc?.brokerId || null;
    }
    if (bid) {
      const broker = await Broker.findById(bid)
        .select("status")
        .lean();
      if (broker?.status === BROKER_STATUS.SUSPENDED) return true;

      // Fallback: broker.status may still be ACTIVE if the admin was
      // suspended before the cascade existed. If this broker HAS admin
      // memberships and none are ACTIVE → treat as suspended.
      const adminMemberships = await BrokerMembership.find({
        brokerId: bid,
        role: { $in: [MEMBERSHIP_ROLES.BROKER_ADMIN, MEMBERSHIP_ROLES.SUB_ADMIN] },
        status: { $ne: MEMBERSHIP_STATUS.DELETED },
      })
        .select("status")
        .lean();
      if (adminMemberships.length) {
        return adminMemberships.every(
          (m) => m.status !== MEMBERSHIP_STATUS.ACTIVE,
        );
      }
    }
    return false;
  } catch (err) {
    console.error("[SUSPENSION] check failed:", err?.message || err);
    return false;
  }
}
