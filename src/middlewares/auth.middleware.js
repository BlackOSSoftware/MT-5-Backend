import jwt from 'jsonwebtoken';
import User from '../models/User.model.js';
import { respondAppLocked } from '../utils/appLock.js';
import { isAccountSuspended } from '../services/accountSuspension.service.js';

export async function authMiddleware(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({
        success: false,
        message: 'Authorization header missing'
      });
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
      return res.status(401).json({
        success: false,
        message: 'Invalid authorization format'
      });
    }

    const token = parts[1];

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired token'
      });
    }

    // 🔥 updated fields
    const user = await User.findById(decoded.uid)
      .select('_id userType isMailVerified platformRole brokerId name email appLocked')
      .lean();

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'User not found'
      });
    }

    // Admin kill-switch — looks like a network failure on the client.
    if (user.appLocked) {
      return respondAppLocked(res);
    }

    // ✅ mail verification check
    if (!user.isMailVerified) {
      return res.status(403).json({
        success: false,
        message: 'Email not verified'
      });
    }

    // Suspended admin / sub-admin / broker client — block even with a
    // still-valid access token (tokens live up to 30 days).
    if (await isAccountSuspended(user)) {
      return res.status(403).json({
        success: false,
        message: 'Something went wrong. Please try again.'
      });
    }

    req.user = user;
    next();
  } catch {
    return res.status(500).json({
      success: false,
      message: 'Authentication failed'
    });
  }
}
