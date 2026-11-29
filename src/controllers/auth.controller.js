// ═══════════════════════════════════════════════════════════
//  Authentication Controller
//  Handles register, login, OTP for both customers and vendors
// ═══════════════════════════════════════════════════════════

const bcrypt = require('bcryptjs');
const prisma = require('../config/prisma');
const { signToken } = require('../utils/jwt');
const { generateReferralCode } = require('../utils/generators');

// A guest order never gets a customerId — it's just guestName/guestPhone on
// the order row, no User involved. If that same person later registers or
// logs in with the same phone, their past guest orders would otherwise stay
// permanently invisible in their own order history (myOrders only matches
// customerId). Link them in, matching the shape of an order placed while
// logged in (guest fields cleared, deliveryAddress is already authoritative).
async function backfillGuestOrders(phone, customerId) {
  await prisma.order.updateMany({
    where: { customerId: null, guestPhone: phone },
    data: { customerId, guestName: null, guestPhone: null, guestAddress: null },
  });
}

// Every customer gets their own shareable code (retried on the astronomically
// rare unique clash). If they signed up with a friend's code, link the
// referral — PENDING until their first order is delivered, see
// order.controller's DELIVERED handler for the actual crediting. Referral
// failures must never block signup: invalid code, self-referral, an already-
// referred phone re-registering — all just silently skipped, never an error.
// Who is allowed to refer whom.
//
// A customer referral can only come from another customer — that has always
// been the rule, and letting a vendor hand out customer discount codes in their
// own zone would be paying them to discount their own orders.
//
// A vendor referral can come from anyone holding a code. Vendors referring
// vendors is the point (they know the trade), but a customer who introduces
// their local water shop has done exactly as much good.
const REFERRER_ALLOWED = {
  CUSTOMER: (referrer) => referrer.role === 'CUSTOMER',
  VENDOR: (referrer) => referrer.role === 'CUSTOMER' || referrer.role === 'VENDOR',
};

async function vendorReferralReward() {
  const settings = await prisma.commissionSettings.findFirst();
  return settings ? Number(settings.vendorReferralReward) : 1000;
}

async function setupReferral(userId, referralCode, kind = 'CUSTOMER') {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await prisma.user.update({ where: { id: userId }, data: { referralCode: generateReferralCode() } });
      break;
    } catch (err) {
      if (err.code !== 'P2002') throw err; // unique clash on referralCode — retry with a new one
    }
  }

  if (!referralCode || !String(referralCode).trim()) return;
  const code = String(referralCode).trim().toUpperCase();

  const referrer = await prisma.user.findUnique({ where: { referralCode: code } });
  if (!referrer || referrer.id === userId || !REFERRER_ALLOWED[kind]?.(referrer)) return;

  // A new vendor gets orders, not a discount — the reward is one-sided, and
  // paid only once they actually deliver something (see order.controller).
  const bonus = kind === 'VENDOR' ? await vendorReferralReward() : undefined;

  try {
    await prisma.$transaction([
      prisma.user.update({ where: { id: userId }, data: { referredById: referrer.id } }),
      prisma.referral.create({
        data: {
          referrerId: referrer.id,
          refereeId: userId,
          kind,
          ...(kind === 'VENDOR' && { referrerBonus: bonus, refereeDiscount: 0 }),
        },
      }),
    ]);
  } catch (err) {
    if (err.code !== 'P2002') throw err; // refereeId already has a referral row — ignore
  }
}

// Account approval gates login itself (as in v1). KYC approval gates "going
// live" — accepting/managing orders — enforced separately by
// requireApprovedVendor/requireApprovedRider, not here. Gating login on KYC
// too would be circular: KYC submission itself requires a JWT, so a
// vendor/rider with an approved account but no KYC yet would have no way to
// log in and reach the KYC endpoint.
//
// Shared by both login paths on purpose — this check used to live inline in
// password login only, which let a suspended vendor sidestep it entirely by
// logging in through OTP instead. Returns the rejection message, or null when
// the account is clear to hold a session.
function accountBlockedMessage(user) {
  if (user.role !== 'VENDOR' && user.role !== 'RIDER') return null;
  if (user.vendorStatus === 'APPROVED') return null;

  const label = user.role === 'VENDOR' ? 'Vendor' : 'Rider';
  if (user.vendorStatus === 'REJECTED') {
    return `${label} application rejected${user.rejectedReason ? `: ${user.rejectedReason}` : ''}.`;
  }
  if (user.vendorStatus === 'SUSPENDED') {
    return `${label} account suspended. Contact FlowX admin.`;
  }
  return `${label} account status: ${user.vendorStatus}. Awaiting approval.`;
}

// The user shape every login path returns. vendorStatus/kycStatus matter to
// the frontend's portal guards (vendor-portal/rider-portal layouts read them
// straight off the persisted auth store) — omitting them, as OTP login used
// to, left those guards comparing against undefined and bouncing approved
// vendors back out of their own portal.
const sessionUser = (user) => ({
  id: user.id,
  name: user.name,
  phone: user.phone,
  role: user.role,
  vendorStatus: user.vendorStatus,
  kycStatus: user.kycStatus,
});

const PK_PHONE_REGEX = /^(\+92|0)?3\d{9}$/;

// Spaces and dashes are common when people type a number ("0300-1234567");
// strip them so the same phone can't end up as two accounts.
const normalizePhone = (phone) => (phone == null ? '' : String(phone).replace(/[\s-]/g, ''));

// ─────────────────────────────────────────────
// Register a customer — phone + password, signed in straight away.
//
// There is no OTP step: no SMS gateway is configured, and the client decided
// not to use OTP/SMS at all (2026-11). The phone number is therefore not
// verified — isVerified stays false — which is the same trust level a guest
// order already has.
// ─────────────────────────────────────────────
exports.registerCustomer = async (req, res, next) => {
  try {
    const { name, email, password, zoneId, defaultAddress, referralCode } = req.body;
    const phone = normalizePhone(req.body.phone);

    if (!name || !String(name).trim() || !phone || !password) {
      return res.status(400).json({ success: false, message: 'Name, phone and password are required' });
    }
    if (!PK_PHONE_REGEX.test(phone)) {
      return res.status(400).json({ success: false, message: 'A valid Pakistani phone number is required' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const existing = await prisma.user.findUnique({ where: { phone } });
    if (existing) {
      // An account created by the old OTP flow has no password. It must NOT
      // be claimable here — anyone could type that phone number and take over
      // its order history and saved address. An admin sets a temporary
      // password instead (POST /api/admin/users/reset-password).
      const message = existing.password
        ? 'This phone number already has an account. Please sign in.'
        : 'This phone number already has an account without a password. Message us on WhatsApp and we will set one up for you.';
      return res.status(409).json({ success: false, message });
    }

    if (zoneId && !(await prisma.zone.findUnique({ where: { id: zoneId } }))) {
      return res.status(400).json({ success: false, message: 'Invalid zone' });
    }

    const user = await prisma.user.create({
      data: {
        name: String(name).trim(),
        phone,
        email: email ? String(email).trim() : undefined,
        password: await bcrypt.hash(String(password), 10),
        role: 'CUSTOMER',
        zoneId: zoneId || undefined,
        defaultAddress,
        isVerified: false,
      },
    });

    await setupReferral(user.id, referralCode);
    await backfillGuestOrders(phone, user.id);

    const token = signToken({ id: user.id, role: user.role, tokenVersion: user.tokenVersion });
    res.status(201).json({ success: true, message: 'Account created', token, user: sessionUser(user) });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Register a vendor (status = PENDING)
// ─────────────────────────────────────────────
exports.registerVendor = async (req, res, next) => {
  try {
    const { name, cnic, password, zoneId, referralCode, productIds } = req.body;
    const phone = normalizePhone(req.body.phone);

    if (!name || !String(name).trim() || !phone || !password || !zoneId) {
      return res.status(400).json({ success: false, message: 'Name, phone, password, and zone are required' });
    }
    if (!PK_PHONE_REGEX.test(phone)) {
      return res.status(400).json({ success: false, message: 'A valid Pakistani phone number is required' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const existing = await prisma.user.findUnique({ where: { phone } });
    if (existing) {
      return res.status(409).json({ success: false, message: 'Phone already registered' });
    }

    const zoneExists = await prisma.zone.findUnique({ where: { id: zoneId } });
    if (!zoneExists) {
      return res.status(400).json({ success: false, message: 'Invalid zone' });
    }

    // Which catalog products this vendor supplies. VendorProduct is opt-out
    // (no row = supplies it, see schema.prisma), so the products they did NOT
    // tick are stored as inStock:false rows — exactly what findNextVendor
    // already reads to skip a vendor for an order. Omitting productIds keeps
    // the old behaviour (supplies everything) for older clients.
    let unsupplied = [];
    if (productIds !== undefined) {
      if (!Array.isArray(productIds) || productIds.length === 0 || !productIds.every((id) => typeof id === 'string')) {
        return res.status(400).json({ success: false, message: 'Select at least one product you supply' });
      }
      const active = await prisma.product.findMany({ where: { isActive: true }, select: { id: true } });
      const activeIds = new Set(active.map((p) => p.id));
      if (!productIds.every((id) => activeIds.has(id))) {
        return res.status(400).json({ success: false, message: 'Invalid product selection' });
      }
      const chosen = new Set(productIds);
      unsupplied = [...activeIds].filter((id) => !chosen.has(id));
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const vendor = await prisma.user.create({
      data: {
        name: String(name).trim(),
        phone,
        password: hashedPassword,
        cnic,
        zoneId,
        role: 'VENDOR',
        vendorStatus: 'PENDING',
        isVerified: false,
        ...(unsupplied.length && {
          vendorProducts: { create: unsupplied.map((productId) => ({ productId, inStock: false })) },
        }),
      },
    });

    // Gives this vendor their own code to share, and links the one they signed
    // up with. Never allowed to fail the registration — same rule as customers.
    await setupReferral(vendor.id, referralCode, 'VENDOR');

    res.status(201).json({
      success: true,
      message: 'Vendor application submitted. Admin will review within 24 hours.',
      vendorId: vendor.id,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Register a rider (status = PENDING) — mirrors registerVendor.
// Account approval (vendorStatus, reused across VENDOR/RIDER) and KYC
// approval (kycStatus) are separate gates; both must be APPROVED before
// a rider can log in — see submitKyc below and login()'s check.
// ─────────────────────────────────────────────
exports.registerRider = async (req, res, next) => {
  try {
    const { name, password, vehicleDetails, zoneId } = req.body;
    const phone = normalizePhone(req.body.phone);

    if (!name || !String(name).trim() || !phone || !password || !zoneId) {
      return res.status(400).json({ success: false, message: 'Name, phone, password, and zone are required' });
    }
    if (!PK_PHONE_REGEX.test(phone)) {
      return res.status(400).json({ success: false, message: 'A valid Pakistani phone number is required' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    const existing = await prisma.user.findUnique({ where: { phone } });
    if (existing) {
      return res.status(409).json({ success: false, message: 'Phone already registered' });
    }

    const zoneExists = await prisma.zone.findUnique({ where: { id: zoneId } });
    if (!zoneExists) {
      return res.status(400).json({ success: false, message: 'Invalid zone' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const rider = await prisma.user.create({
      data: {
        name: String(name).trim(),
        phone,
        password: hashedPassword,
        vehicleDetails,
        zoneId,
        role: 'RIDER',
        vendorStatus: 'PENDING', // reused as the generic account-approval status
        isVerified: false,
      },
    });

    res.status(201).json({
      success: true,
      message: 'Rider application submitted. Admin will review within 24 hours.',
      riderId: rider.id,
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Submit KYC documents (vendor or rider, own account) — separate step from
// registration. Sets kycStatus = PENDING for admin review.
//
// Storage: MVP stores documents as base64 data URIs directly on the User
// row (cnicFront/cnicBack/selfieUrl are just String columns). This avoids
// any third-party dependency but bloats the database and doesn't scale —
// flag to client: a real file store (S3, Cloudinary's free tier, etc.)
// is the correct long-term answer and is additional cost/infra to wire up.
// Swapping later just means these fields hold a URL instead of a data URI;
// no schema change required.
// ─────────────────────────────────────────────
const MAX_DATA_URI_LENGTH = 4 * 1024 * 1024; // ~4MB string (~3MB image) per file

// Only ever a base64 data: URI of an actual raster image — not an arbitrary
// URL. Two reasons: (1) the size cap below only fired for strings starting
// with "data:", so any other string (e.g. a bare https:// URL) bypassed size
// checking entirely, bounded only by the 15MB JSON body limit; (2) these
// values are rendered as <img src> straight into the admin KYC review UI —
// an attacker-controlled URL there is a way to beacon the admin's IP/UA and
// the exact review timestamp to an external host on every review.
const KYC_DATA_URI_RE = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/]+=*$/;

exports.submitKyc = async (req, res, next) => {
  try {
    const { cnicFront, cnicBack, selfieUrl } = req.body;

    if (!cnicFront || !cnicBack || !selfieUrl) {
      return res.status(400).json({ success: false, message: 'CNIC front, CNIC back, and selfie are all required' });
    }

    for (const [field, value] of Object.entries({ cnicFront, cnicBack, selfieUrl })) {
      if (typeof value !== 'string' || !KYC_DATA_URI_RE.test(value)) {
        return res.status(400).json({ success: false, message: `${field} must be a base64-encoded PNG/JPEG/WEBP image` });
      }
      if (value.length > MAX_DATA_URI_LENGTH) {
        return res.status(413).json({ success: false, message: `${field} is too large (max ~3MB image)` });
      }
    }

    const user = await prisma.user.update({
      where: { id: req.user.id },
      data: { cnicFront, cnicBack, selfieUrl, kycStatus: 'PENDING' },
      select: { id: true, name: true, kycStatus: true },
    });

    res.json({ success: true, message: 'KYC submitted for review', user });
  } catch (err) {
    next(err);
  }
};

// OTP login/verification was removed (2026-11): there is no SMS gateway and
// the client decided against OTP/SMS. Every account signs in with phone +
// password; see auth.routes.js for the 410 stubs left on the old paths.

// ─────────────────────────────────────────────
// Login with phone + password — every role (customer, vendor, rider, admin)
// ─────────────────────────────────────────────
exports.login = async (req, res, next) => {
  try {
    const { password } = req.body;
    const phone = normalizePhone(req.body.phone);
    if (!phone || !password) {
      return res.status(400).json({ success: false, message: 'Phone and password required' });
    }

    // Older vendor/rider signups stored the phone exactly as typed, dashes
    // and all, so fall back to the raw form when the normalized one misses.
    const raw = String(req.body.phone).trim();
    const user =
      (await prisma.user.findUnique({ where: { phone } })) ||
      (raw !== phone ? await prisma.user.findUnique({ where: { phone: raw } }) : null);
    if (!user || !user.password) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const blocked = accountBlockedMessage(user);
    if (blocked) return res.status(403).json({ success: false, message: blocked });

    if (user.role === 'CUSTOMER') await backfillGuestOrders(user.phone, user.id);

    const token = signToken({ id: user.id, role: user.role, tokenVersion: user.tokenVersion });

    res.json({
      success: true,
      token,
      user: sessionUser(user),
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Get current user profile (requires auth)
// ─────────────────────────────────────────────
exports.me = async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true, name: true, phone: true, email: true, role: true,
        vendorStatus: true, kycStatus: true, rejectedReason: true, isVerified: true, defaultAddress: true,
        vehicleDetails: true, businessName: true, shopDetails: true, isOpen: true, stockStatus: true, isOnline: true,
        codLimit: true, codLiability: true, isFrozen: true,
        zone: { select: { id: true, name: true } },
      },
    });
    res.json({ success: true, user });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Update current user's own profile (name, email, address — self-service
// only; role-gated fields like vendorStatus go through admin endpoints)
// ─────────────────────────────────────────────
exports.updateMe = async (req, res, next) => {
  try {
    const { name, email, defaultAddress } = req.body;
    const data = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ success: false, message: 'name must be a non-empty string' });
      }
      data.name = name.trim();
    }
    if (email !== undefined) {
      data.email = email === null || email === '' ? null : String(email).trim();
    }
    if (defaultAddress !== undefined) {
      data.defaultAddress = defaultAddress === null || defaultAddress === '' ? null : String(defaultAddress).trim();
    }
    if (Object.keys(data).length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }

    const user = await prisma.user.update({
      where: { id: req.user.id },
      data,
      select: { id: true, name: true, phone: true, email: true, role: true, defaultAddress: true },
    });
    res.json({ success: true, user });
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ success: false, message: 'That email is already in use' });
    }
    next(err);
  }
};

// ─────────────────────────────────────────────
// Invalidate every JWT previously issued to this account. Bumping
// tokenVersion makes every existing token's embedded claim stale, so the
// next request on any of them hits requireAuth's version check and is
// rejected — including the token used to make this very call, which is why
// the response can't rely on being able to make another authenticated call
// right after.
// ─────────────────────────────────────────────
exports.logoutAll = async (req, res, next) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { tokenVersion: { increment: 1 } },
    });
    res.json({ success: true, message: 'Logged out of all sessions' });
  } catch (err) {
    next(err);
  }
};
