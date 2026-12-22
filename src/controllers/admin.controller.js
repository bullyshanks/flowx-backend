// ── Admin dashboard analytics ──
const prisma = require('../config/prisma');
const { countStrandedOrders } = require('../services/assignment.service');

exports.dashboard = async (req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);

    const [
      totalCustomers, totalVendors, pendingVendors, totalRiders, pendingRiders,
      todayOrders, monthOrders, pendingOrders,
      activeSubscriptions, totalRevenueAgg, monthRevenueAgg,
      codCollectedAgg, onlineReceivedAgg, codLiabilityAgg, commissionAgg, frozenVendors, frozenRiders,
      strandedOrders,
    ] = await Promise.all([
      prisma.user.count({ where: { role: 'CUSTOMER' } }),
      prisma.user.count({ where: { role: 'VENDOR', vendorStatus: 'APPROVED' } }),
      prisma.user.count({ where: { role: 'VENDOR', vendorStatus: 'PENDING' } }),
      prisma.user.count({ where: { role: 'RIDER', vendorStatus: 'APPROVED' } }),
      prisma.user.count({ where: { role: 'RIDER', vendorStatus: 'PENDING' } }),
      prisma.order.count({ where: { createdAt: { gte: today } } }),
      prisma.order.count({ where: { createdAt: { gte: startOfMonth } } }),
      prisma.order.count({ where: { status: { in: ['PENDING', 'CONFIRMED'] } } }),
      prisma.subscription.count({ where: { status: 'ACTIVE' } }),
      prisma.order.aggregate({ _sum: { total: true }, where: { status: 'DELIVERED' } }),
      prisma.order.aggregate({ _sum: { total: true }, where: { status: 'DELIVERED', createdAt: { gte: startOfMonth } } }),
      prisma.order.aggregate({ _sum: { total: true }, where: { status: 'DELIVERED', paymentMethod: 'COD' } }),
      // "Received" has to mean money we can actually account for. This once
      // summed every delivered non-COD order — the best proxy available before
      // the gateways existed — so abandoned checkouts inflated revenue. Every
      // prepaid method now has a real confirmation behind paymentStatus: the
      // gateways set it from a verified callback, and bank transfers are
      // confirmed by an admin (finance.markOrderPaid). Count only those.
      prisma.order.aggregate({
        _sum: { total: true },
        where: {
          status: 'DELIVERED',
          paymentStatus: 'PAID',
          paymentMethod: { in: ['JAZZCASH', 'EASYPAISA', 'CARD', 'BANK_TRANSFER'] },
        },
      }),
      prisma.user.aggregate({ _sum: { codLiability: true }, where: { role: 'VENDOR' } }),
      prisma.ledgerEntry.aggregate({ _sum: { amount: true }, where: { type: 'COMMISSION_DEDUCTED' } }),
      prisma.user.count({ where: { role: 'VENDOR', isFrozen: true } }),
      prisma.user.count({ where: { role: 'RIDER', isFrozen: true } }),
      // Orders with no vendor and no live offer. The sweep keeps retrying
      // these, but if the number stays above zero it means a whole zone has
      // nobody open — that needs a human, not another retry.
      countStrandedOrders(),
    ]);

    res.json({
      success: true,
      stats: {
        users: {
          customers: totalCustomers,
          vendors: totalVendors, pendingVendors,
          riders: totalRiders, pendingRiders,
        },
        orders: {
          today: todayOrders, month: monthOrders, pending: pendingOrders,
          stranded: strandedOrders,
        },
        subscriptions: { active: activeSubscriptions },
        revenue: {
          total: Number(totalRevenueAgg._sum.total || 0),
          month: Number(monthRevenueAgg._sum.total || 0),
        },
        finance: {
          codCollected: Number(codCollectedAgg._sum.total || 0),
          onlineReceived: Number(onlineReceivedAgg._sum.total || 0),
          outstandingCodLiability: Number(codLiabilityAgg._sum.codLiability || 0),
          commissionRevenue: -Number(commissionAgg._sum.amount || 0),
          frozenVendors,
          frozenRiders,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// Order count grouped by status
exports.ordersByStatus = async (req, res, next) => {
  try {
    const data = await prisma.order.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// Top zones by order volume
exports.topZones = async (req, res, next) => {
  try {
    const data = await prisma.order.groupBy({
      by: ['zoneId'],
      _count: { _all: true },
      orderBy: { _count: { id: 'desc' } },
      take: 10,
    });

    const zoneIds = data.map((d) => d.zoneId);
    const zones = await prisma.zone.findMany({ where: { id: { in: zoneIds } } });

    const result = data.map((d) => ({
      zone: zones.find((z) => z.id === d.zoneId)?.name || 'Unknown',
      orderCount: d._count._all,
    }));

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────
// Admin: set a temporary password for a customer, vendor or rider.
//
// With OTP gone there is no self-service way into an account that has no
// password (every customer the old OTP flow created) or whose owner forgot
// it. The admin looks the account up by phone, gets a one-time temporary
// password back, and hands it over (e.g. on WhatsApp). tokenVersion is bumped
// so any session on the old credentials is cut off.
//
// Never for ADMIN accounts: an admin who can reset another admin's password
// can take that account over. Admin passwords rotate via Key Vault + seed
// (see CLAUDE.md "Rotating credentials").
// ─────────────────────────────────────────────
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

// No 0/O/1/l/I — it gets read aloud or retyped from a WhatsApp message.
const TEMP_PASSWORD_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const tempPassword = () =>
  Array.from({ length: 10 }, () => TEMP_PASSWORD_CHARS[crypto.randomInt(0, TEMP_PASSWORD_CHARS.length)]).join('');

exports.resetUserPassword = async (req, res, next) => {
  try {
    const phone = String(req.body.phone || '').replace(/[\s-]/g, '');
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone is required' });
    }

    const user = await prisma.user.findUnique({ where: { phone } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'No account with that phone number' });
    }
    if (user.role === 'ADMIN') {
      return res.status(403).json({ success: false, message: 'Admin passwords cannot be reset here' });
    }

    const password = tempPassword();
    await prisma.user.update({
      where: { id: user.id },
      data: { password: await bcrypt.hash(password, 10), tokenVersion: { increment: 1 } },
    });

    res.json({
      success: true,
      user: { id: user.id, name: user.name, role: user.role },
      tempPassword: password,
    });
  } catch (err) {
    next(err);
  }
};
