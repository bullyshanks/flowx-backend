const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/auth.controller');
const { requireAuth, requireRole } = require('../middleware/auth');

// Customer registration
router.post('/register/customer', ctrl.registerCustomer);

// Vendor registration
router.post('/register/vendor', ctrl.registerVendor);

// Rider registration
router.post('/register/rider', ctrl.registerRider);

// KYC submission (shared by vendor and rider, own account)
router.post('/kyc', requireAuth, requireRole('VENDOR', 'RIDER'), ctrl.submitKyc);

// OTP login was removed (no SMS gateway; client decided against OTP/SMS).
// 410 rather than 404 so an old cached frontend gets a clear message.
const otpGone = (req, res) =>
  res.status(410).json({ success: false, message: 'OTP sign-in is no longer available. Please sign in with your phone and password.' });
router.post('/otp/send', otpGone);
router.post('/otp/verify', otpGone);

// Password login — every role
router.post('/login', ctrl.login);

// Current user
router.get('/me', requireAuth, ctrl.me);
router.patch('/me', requireAuth, ctrl.updateMe);

// Revoke every JWT issued for this account (stolen token, shared device, etc.)
router.post('/logout-all', requireAuth, ctrl.logoutAll);

module.exports = router;
