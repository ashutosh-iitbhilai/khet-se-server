/**
 * Admin console: platform overview, people (customers, farmers, delivery partners), farmer
 * verification, orders and transactions. Every change is written to the audit trail.
 */
import { duplicateWarnings, legacyDecision, reviewDetails, type AppliedDecision, type ProfileDecision, type ReviewDecision } from '../modules/farmer-onboarding';
import { Types, type FilterQuery } from 'mongoose';
import { AdminAction, type AdminActionType } from '../models/AdminAction';
import { Address } from '../models/Address';
import { Delivery } from '../models/Delivery';
import { DeliveryPartner } from '../models/DeliveryPartner';
import { Farm } from '../models/Farm';
import { Farmer } from '../models/Farmer';
import { Inventory } from '../models/Inventory';
import { Order, type IOrder } from '../models/Order';
import { Payment } from '../models/Payment';
import { User, type UserRole } from '../models/User';
import { invalidateRecommendations } from '../config/cache';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { escapeRegex, pageMeta, skipFor } from '../utils/pagination';
import { forCustomer, transitionGroup } from './order/order.service';
import { setUserStatus } from './user.service';
import { ensureFarmerForUser } from './farmer.service';
import { layout, sendEmail } from './email.service';
import { env } from '../config/env';
import { OutboxMessage, outboxHealth } from '../modules/notifications';
import { EmailLog } from '../models/EmailLog';

const DAY = 86_400_000;
const oid = (id: string) => new Types.ObjectId(id);

async function audit(adminId: string, action: AdminActionType, target: { type: 'user' | 'farmer' | 'order'; id: Types.ObjectId | string; label: string }, note?: string, details?: Record<string, unknown>) {
  await AdminAction.create({ admin: adminId, action, targetType: target.type, targetId: target.id, targetLabel: target.label, note, details });
  logger.info(`Admin ${adminId}: ${action} ${target.label}${note ? ` — ${note}` : ''}`);
}

/** Refund still owed on an order: what became due minus what was recorded as paid back. */
export const refundOutstanding = (o: Pick<IOrder, 'refundDue' | 'refundsSettled'>) =>
  Math.max(0, Math.round(((o.refundDue ?? 0) - (o.refundsSettled ?? []).reduce((s, r) => s + r.amount, 0)) * 100) / 100);

// ─── Overview ───────────────────────────────────────────────────────────────

export async function overview() {
  const now = Date.now();
  const IST = 330 * 60_000;
  const today = new Date(Math.floor((now + IST) / DAY) * DAY - IST); // midnight in India
  const week = new Date(now - 7 * DAY);
  const month = new Date(now - 30 * DAY);

  const [roles, suspended, profilePending, organicPending, ordersToday, ordersWeek, groupStatus, gmv, cod, refunds, jobs, recent] = await Promise.all([
    User.aggregate<{ _id: UserRole; n: number }>([{ $group: { _id: '$role', n: { $sum: 1 } } }]),
    User.countDocuments({ status: 'suspended' }),
    countWaitingProfiles(),
    Farmer.countDocuments({ 'organicCertification.status': 'pending' }),
    Order.countDocuments({ createdAt: { $gte: today } }),
    Order.countDocuments({ createdAt: { $gte: week } }),
    Order.aggregate<{ _id: string; n: number }>([{ $unwind: '$groups' }, { $group: { _id: '$groups.status', n: { $sum: 1 } } }]),
    // Value of produce delivered in the last 30 days.
    Order.aggregate<{ _id: null; total: number; orders: number }>([
      { $match: { createdAt: { $gte: month } } },
      { $unwind: '$groups' },
      { $match: { 'groups.status': 'delivered' } },
      { $group: { _id: null, total: { $sum: '$groups.total' }, orders: { $addToSet: '$_id' } } },
      { $project: { total: 1, orders: { $size: '$orders' } } },
    ]),
    // Cash still to be collected on open COD groups.
    Order.aggregate<{ _id: null; total: number }>([
      { $match: { paymentMethod: 'cod' } },
      { $unwind: '$groups' },
      { $match: { 'groups.status': { $in: ['pending', 'accepted', 'packed', 'out_for_delivery'] } } },
      { $group: { _id: null, total: { $sum: '$groups.total' } } },
    ]),
    Order.find({ refundDue: { $gt: 0 } }, 'refundDue refundsSettled').lean(),
    Delivery.aggregate<{ _id: string; n: number }>([{ $match: { mode: 'partner' } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Order.find({}, 'orderNumber grandTotal status paymentMethod paymentStatus createdAt address.name').sort({ createdAt: -1 }).limit(8).lean(),
  ]);
  const count = <T extends { _id: string; n: number }>(rows: T[], key: string) => rows.find((r) => r._id === key)?.n ?? 0;
  const refundRows = refunds.map(refundOutstanding).filter((x) => x > 0);

  return {
    users: {
      customers: count(roles, 'customer'),
      farmers: count(roles, 'farmer'),
      admins: count(roles, 'admin'),
      suspended,
    },
    verification: { profilesPending: profilePending, organicPending },
    orders: {
      today: ordersToday,
      last7Days: ordersWeek,
      groups: Object.fromEntries(groupStatus.map((g) => [g._id, g.n])),
    },
    money: {
      deliveredLast30Days: gmv[0]?.total ?? 0,
      ordersDeliveredLast30Days: gmv[0]?.orders ?? 0,
      codToCollect: cod[0]?.total ?? 0,
      refundsOutstanding: Math.round(refundRows.reduce((a, b) => a + b, 0) * 100) / 100,
      refundsOutstandingOrders: refundRows.length,
    },
    deliveries: { open: count(jobs, 'requested'), assigned: count(jobs, 'assigned'), onTheWay: count(jobs, 'out_for_delivery') },
    recentOrders: recent.map((o) => ({ id: String(o._id), orderNumber: o.orderNumber, customer: o.address.name, total: o.grandTotal, status: o.status, paymentMethod: o.paymentMethod, paymentStatus: o.paymentStatus, createdAt: o.createdAt })),
  };
}

// ─── People ─────────────────────────────────────────────────────────────────

export interface UserQuery {
  role?: UserRole;
  status?: 'active' | 'suspended';
  q?: string;
  page: number;
  limit: number;
}

export async function listUsers(q: UserQuery) {
  const filter: FilterQuery<unknown> = {};
  if (q.role) filter.role = q.role;
  if (q.status) filter.status = q.status;
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q.trim()), 'i');
    const digits = q.q.replace(/\D/g, '');
    filter.$or = [{ name: rx }, { email: rx }, ...(digits.length >= 3 ? [{ phone: new RegExp(escapeRegex(digits.slice(-10))) }] : [])];
  }
  const [users, total] = await Promise.all([
    User.find(filter, 'name email phone role status createdAt lastLoginAt').sort({ createdAt: -1 }).skip(skipFor(q.page, q.limit)).limit(q.limit).lean(),
    User.countDocuments(filter),
  ]);
  // Farmers' verification state, for the list.
  const farmers = await Farmer.find({ user: { $in: users.filter((u) => u.role === 'farmer').map((u) => u._id) } }, 'user profileStatus organicCertification.status').lean();
  const fByUser = new Map(farmers.map((f) => [String(f.user), f]));
  return {
    items: users.map((u) => {
      const f = fByUser.get(String(u._id));
      return {
        id: String(u._id), name: u.name, email: u.email, phone: u.phone, role: u.role, status: u.status, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt,
        farmer: f ? { id: String(f._id), profileStatus: f.profileStatus, organicStatus: f.organicCertification?.status } : undefined,
      };
    }),
    meta: pageMeta(q.page, q.limit, total),
  };
}

export async function userDetail(id: string) {
  const user = await User.findById(id, 'name email phone role status createdAt lastLoginAt').lean();
  if (!user) throw ApiError.notFound('User not found');
  const base = { id: String(user._id), name: user.name, email: user.email, phone: user.phone, role: user.role, status: user.status, createdAt: user.createdAt, lastLoginAt: user.lastLoginAt };
  const history = await AdminAction.find({ targetId: { $in: [user._id] } }).sort({ createdAt: -1 }).limit(20).populate<{ admin: { name: string } }>('admin', 'name').lean();
  const actions = history.map((a) => ({ id: String(a._id), action: a.action, note: a.note, by: a.admin?.name, at: a.createdAt }));

  if (user.role === 'customer') {
    const [orders, addresses, stats] = await Promise.all([
      Order.find({ customer: user._id }, 'orderNumber grandTotal status paymentStatus createdAt').sort({ createdAt: -1 }).limit(10).lean(),
      Address.find({ user: user._id }, 'label line1 landmark city pincode').lean(),
      Order.aggregate<{ _id: null; orders: number; spent: number }>([
        { $match: { customer: user._id, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, orders: { $sum: 1 }, spent: { $sum: '$grandTotal' } } },
      ]),
    ]);
    return { ...base, actions, customer: { orders: orders.map((o) => ({ id: String(o._id), ...o, _id: undefined })), addresses, totals: { orders: stats[0]?.orders ?? 0, spent: stats[0]?.spent ?? 0 } } };
  }
  if (user.role === 'farmer') {
    const farmer = await Farmer.findOne({ user: user._id }).lean();
    if (!farmer) return { ...base, actions };
    const [farms, listings, sales] = await Promise.all([
      Farm.find({ farmer: farmer._id }, 'name address location deliveryRadiusKm isActive deliveryAvailable').lean(),
      Inventory.countDocuments({ farmer: farmer._id, isActive: true }),
      Order.aggregate<{ _id: string; n: number; total: number }>([
        { $unwind: '$groups' },
        { $match: { 'groups.farmer': farmer._id } },
        { $group: { _id: '$groups.status', n: { $sum: 1 }, total: { $sum: '$groups.total' } } },
      ]),
    ]);
    return {
      ...base,
      actions: [...actions, ...(await farmerActions(farmer._id))].sort((a, b) => +new Date(b.at) - +new Date(a.at)),
      farmer: {
        id: String(farmer._id), bio: farmer.bio, experienceYears: farmer.experienceYears, practices: farmer.practices,
        profileStatus: farmer.profileStatus, profileReviewNote: farmer.profileReviewNote,
        organicCertification: farmer.organicCertification, ratingAvg: farmer.ratingAvg, ratingCount: farmer.ratingCount,
        farms: farms.map((f) => ({ id: String(f._id), name: f.name, village: f.address?.village, district: f.address?.district, deliveryRadiusKm: f.deliveryRadiusKm, isActive: f.isActive, deliveryAvailable: f.deliveryAvailable, location: { lng: f.location.coordinates[0], lat: f.location.coordinates[1] } })),
        activeListings: listings,
        sales: Object.fromEntries(sales.map((s) => [s._id, { groups: s.n, total: s.total }])),
      },
    };
  }
  if (user.role === 'delivery') {
    const partner = await DeliveryPartner.findOne({ user: user._id }).lean();
    if (!partner) return { ...base, actions };
    const [active, [done]] = await Promise.all([
      Delivery.countDocuments({ partner: partner._id, status: { $in: ['assigned', 'out_for_delivery'] } }),
      Delivery.aggregate<{ n: number; earned: number; cash: number; km: number }>([
        { $match: { partner: partner._id, status: 'delivered' } },
        { $group: { _id: null, n: { $sum: 1 }, earned: { $sum: { $ifNull: ['$payout', 0] } }, cash: { $sum: { $ifNull: ['$codAmount', 0] } }, km: { $sum: '$distanceKm' } } },
      ]),
    ]);
    const fresh = partner.isOnline && partner.lastSeenAt && Date.now() - partner.lastSeenAt.getTime() <= 3 * 60_000;
    return {
      ...base,
      actions,
      partner: {
        approved: Boolean(partner.approvedAt),
        approvedAt: partner.approvedAt,
        vehicle: partner.vehicle,
        online: Boolean(fresh),
        lastSeenAt: partner.lastSeenAt,
        location: partner.lastLocation ? { lng: partner.lastLocation.coordinates[0], lat: partner.lastLocation.coordinates[1] } : null,
        activeJobs: active,
        delivered: done?.n ?? 0,
        earned: done?.earned ?? 0,
        cashCollected: done?.cash ?? 0,
        km: Math.round((done?.km ?? 0) * 10) / 10,
      },
    };
  }
  return { ...base, actions };
}

async function farmerActions(farmerId: Types.ObjectId) {
  const rows = await AdminAction.find({ targetType: 'farmer', targetId: farmerId }).sort({ createdAt: -1 }).limit(20).populate<{ admin: { name: string } }>('admin', 'name').lean();
  return rows.map((a) => ({ id: String(a._id), action: a.action, note: a.note, by: a.admin?.name, at: a.createdAt }));
}

/**
 * Creates a customer or farmer account for someone who can't sign up themselves. The account
 * has no password: the person logs in with a code sent to their email (or sets a password with
 * "Forgot password"). A welcome email tells them how; if it cannot be sent the account still
 * exists and the admin is told.
 */
export async function createUser(adminId: string, input: { name: string; email: string; phone: string; role: 'customer' | 'farmer' | 'delivery' }) {
  if (await User.exists({ email: input.email })) {
    throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.', [{ field: 'email', message: 'Already registered' }]);
  }
  if (await User.exists({ phone: input.phone })) {
    throw new ApiError(409, 'PHONE_TAKEN', 'An account with this mobile number already exists.', [{ field: 'phone', message: 'Already registered' }]);
  }
  const user = await User.create({ name: input.name, email: input.email, phone: input.phone, role: input.role, status: 'active' });
  if (user.role === 'farmer') await ensureFarmerForUser(user._id);
  // Made by an admin, so approved straight away.
  if (user.role === 'delivery') await DeliveryPartner.updateOne({ user: user._id }, { $setOnInsert: { user: user._id }, $set: { approvedAt: new Date(), approvedBy: adminId } }, { upsert: true });
  await audit(adminId, 'user.created', { type: 'user', id: user._id, label: `${user.name} (${user.role})` }, undefined, { email: user.email, phone: user.phone });

  const login = `${env.WEB_URL}/login`;
  const what =
    user.role === 'farmer' ? 'a farmer account, so you can sell your produce' : user.role === 'delivery' ? 'a delivery partner account, so you can deliver Khet Se orders' : 'an account, so you can order fresh produce';
  const mail = {
    to: user.email!,
    kind: 'welcome',
    subject: 'Your Khet Se account is ready',
    text: `Namaste ${user.name},\n\nThe Khet Se team has made ${what}.\nLog in at ${login}: choose "Code by email", enter ${user.email} and type the code we send you.\nTo use a password instead, choose "Forgot password" on the login page.`,
    html: layout({
      heading: 'Your Khet Se account is ready',
      paragraphs: [`Namaste ${user.name},`, `The Khet Se team has made ${what}.`, `To log in, choose "Code by email", enter ${user.email} and type the code we send you. To use a password instead, choose "Forgot password" on the login page.`],
      button: { label: 'Log in to Khet Se', url: login },
      footer: "If you didn't expect this, reply to this email or ignore it.",
    }),
  };
  let welcomeEmailSent = true;
  try {
    await sendEmail(mail);
  } catch (err) {
    // Not lost: the notification queue retries it (1, 5, 15, 60 min).
    welcomeEmailSent = false;
    logger.error(`Welcome email to user ${user._id} failed, queued for retry`, err);
    await OutboxMessage.create({ channel: 'email', user: user._id, to: mail.to, template: 'welcome', vars: {}, subject: mail.subject, text: mail.text, html: mail.html, nextAttemptAt: new Date(Date.now() + 60_000) });
  }
  return { user, welcomeEmailSent };
}

/** Approves a delivery partner (offers start reaching them) or withdraws the approval. */
export async function setPartnerApproval(adminId: string, userId: string, approved: boolean, note?: string) {
  const user = await User.findById(userId, 'name role');
  if (!user || user.role !== 'delivery') throw ApiError.notFound('Delivery partner not found');
  const partner = await DeliveryPartner.findOneAndUpdate(
    { user: user._id },
    { $setOnInsert: { user: user._id }, $set: approved ? { approvedAt: new Date(), approvedBy: adminId } : { approvedAt: null, approvedBy: null, isOnline: false } },
    { upsert: true, new: true },
  );
  await audit(adminId, approved ? 'delivery.partner.approved' : 'delivery.partner.unapproved', { type: 'user', id: user._id, label: `${user.name} (delivery partner)` }, note);
  return { id: userId, approved: Boolean(partner.approvedAt) };
}

export async function setStatus(adminId: string, userId: string, status: 'active' | 'suspended', reason: string) {
  if (adminId === userId) throw ApiError.badRequest('You cannot change your own account status');
  const user = await User.findById(userId, 'name role status');
  if (!user) throw ApiError.notFound('User not found');
  if (user.role === 'admin') throw ApiError.forbidden('Admin accounts are managed outside the console');
  if (user.status === status) return { id: userId, status };
  await setUserStatus(userId, status);
  // A suspended farmer's produce leaves the marketplace immediately.
  if (user.role === 'farmer') void invalidateRecommendations();
  await audit(adminId, status === 'suspended' ? 'user.suspended' : 'user.reactivated', { type: 'user', id: user._id, label: `${user.name} (${user.role})` }, reason);
  return { id: userId, status };
}

// ─── Farmer verification ────────────────────────────────────────────────────

/** Waiting for an admin: applications sent for review, and farms of verified farmers sent for review.
 *  (Applications waiting on the farmer's answer are not counted.) */
async function waitingProfileFilter(): Promise<FilterQuery<unknown>> {
  const farmsWaiting = await Farm.distinct('farmer', { 'workflow.state': { $in: ['PENDING', 'UNDER_REVIEW'] } });
  return { $or: [{ onboardingState: { $in: ['SUBMITTED', 'UNDER_REVIEW'] } }, { _id: { $in: farmsWaiting }, onboardingState: { $in: ['APPROVED', 'ACTIVE'] } }] };
}
async function countWaitingProfiles() {
  return Farmer.countDocuments(await waitingProfileFilter());
}

export type QueueKind = 'all' | 'profile' | 'organic' | 'closed';

export async function verificationQueue(kind: QueueKind, page: number, limit: number) {
  const profileWaiting = await waitingProfileFilter();
  const organicWaiting = { 'organicCertification.status': 'pending' };
  // Rejected and suspended farmers, so they can be reopened or reinstated.
  const closed = { onboardingState: { $in: ['REJECTED', 'SUSPENDED'] } };
  const filter: FilterQuery<unknown> = { profile: profileWaiting, organic: organicWaiting, closed, all: { $or: [profileWaiting, organicWaiting] } }[kind];
  const [rows, total] = await Promise.all([
    Farmer.find(filter).sort({ updatedAt: 1 }).skip(skipFor(page, limit)).limit(limit).populate<{ user: { _id: Types.ObjectId; name: string; phone?: string; email?: string; createdAt: Date } }>('user', 'name phone email createdAt').lean(),
    Farmer.countDocuments(filter),
  ]);
  const ids = rows.map((r) => r._id);
  const [farms, listings, details] = await Promise.all([
    Farm.find({ farmer: { $in: ids } }, 'farmer name address deliveryRadiusKm images photoChecks location workflow.state workflow.reason').lean(),
    Inventory.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { farmer: { $in: ids }, isActive: true } }, { $group: { _id: '$farmer', n: { $sum: 1 } } }]),
    reviewDetails(ids),
  ]);
  const warnings = new Map(await Promise.all(rows.map(async (f) => [String(f._id), await duplicateWarnings(f._id, details.get(String(f._id))?.personal ?? {})] as const)));
  return {
    items: rows.map((f) => {
      const d = details.get(String(f._id));
      const p = d?.personal ?? {};
      return {
        id: String(f._id),
        user: { id: String(f.user._id), name: f.user.name, phone: f.user.phone, email: f.user.email, joined: f.user.createdAt },
        bio: f.bio, experienceYears: f.experienceYears, practices: f.practices,
        onboardingState: f.onboardingState,
        profileStatus: f.profileStatus, profileReviewNote: f.profileReviewNote,
        organicCertification: f.organicCertification,
        application: d ? { reference: d.reference, submittedAt: d.submittedAt, address: p.addressLine, district: p.district, pincode: p.pincode, idType: p.idType, idLast4: p.idLast4, identityDocument: d.identityDocument[0] } : undefined,
        farms: farms
          .filter((x) => String(x.farmer) === String(f._id))
          .map((x) => ({
            id: String(x._id), name: x.name, village: x.address?.village, district: x.address?.district, deliveryRadiusKm: x.deliveryRadiusKm,
            images: x.images ?? [], location: x.location ? { lng: x.location.coordinates[0], lat: x.location.coordinates[1] } : undefined,
            // Where each photo was taken, for comparing with the pin.
            photoChecks: (x.photoChecks ?? []).map((c) => ({ url: c.url, status: c.status, source: c.source, lat: c.lat, lng: c.lng, distanceM: c.distanceM, takenAt: c.takenAt })),
            state: x.workflow?.state, reason: x.workflow?.reason,
          })),
        activeListings: listings.find((l) => String(l._id) === String(f._id))?.n ?? 0,
        warnings: warnings.get(String(f._id)) ?? [],
        waitingSince: d?.submittedAt ?? f.updatedAt,
      };
    }),
    meta: pageMeta(page, limit, total),
  };
}

/** Audit name for each workflow action a decision ran ("reopen" is only the first step of a verify). */
const AUDIT_FOR: Record<AppliedDecision['what'], Record<string, AdminActionType | undefined>> = {
  profile: { approve: 'farmer.profile.verified', reinstate: 'farmer.profile.reinstated', request_info: 'farmer.profile.info_requested', reject: 'farmer.profile.rejected', suspend: 'farmer.profile.suspended' },
  farm: { approve: 'farm.verified', request_info: 'farm.info_requested', reject: 'farm.rejected' },
  organic: { approve: 'farmer.organic.verified', reject: 'farmer.organic.rejected', revoke: 'farmer.organic.revoked' },
};

export async function decideVerification(
  adminId: string,
  farmerId: string,
  input: { profile?: ProfileDecision; farm?: { id: string; decision: ReviewDecision }; organic?: 'verified' | 'rejected'; note?: string },
) {
  const farmer = await Farmer.findById(farmerId).populate<{ user: { name: string } }>('user', 'name');
  if (!farmer) throw ApiError.notFound('Farmer not found');
  if (!input.profile && !input.organic && !input.farm) throw ApiError.badRequest('Choose a decision');
  const needsNote = ['rejected', 'info', 'suspended'].includes(input.profile ?? '') || ['rejected', 'info'].includes(input.farm?.decision ?? '') || input.organic === 'rejected';
  if (needsNote && !input.note?.trim()) {
    throw ApiError.badRequest('Tell the farmer why (they see this note)', [{ field: 'note', message: 'Required for this decision' }]);
  }
  const result = await legacyDecision(adminId, farmerId, input);
  const label = `${farmer.user?.name ?? 'Farmer'} (farmer)`;
  for (const a of result.applied) {
    const action = AUDIT_FOR[a.what][a.action];
    if (!action) continue;
    const details = a.what === 'farm' ? { farm: a.label } : a.what === 'organic' ? { certificateNumber: farmer.organicCertification.certificateNumber, issuer: farmer.organicCertification.issuer } : undefined;
    await audit(adminId, action, { type: 'farmer', id: farmer._id, label }, input.note, details);
  }
  return result;
}

// ─── Email log ──────────────────────────────────────────────────────────────

/** Every email the app tried to send (last 30 days), plus the retry queue's state. */
export async function emailLog(q: { status?: 'sent' | 'failed' | 'logged'; q?: string; page: number; limit: number }) {
  const filter: FilterQuery<unknown> = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.q ? { $or: [{ to: new RegExp(escapeRegex(q.q), 'i') }, { kind: new RegExp(escapeRegex(q.q), 'i') }] } : {}),
  };
  const since = new Date(Date.now() - DAY);
  const [rows, total, last24h, queue] = await Promise.all([
    EmailLog.find(filter).sort({ createdAt: -1 }).skip(skipFor(q.page, q.limit)).limit(q.limit).lean(),
    EmailLog.countDocuments(filter),
    EmailLog.aggregate<{ _id: string; n: number }>([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    outboxHealth(),
  ]);
  return {
    items: rows.map((r) => ({ id: String(r._id), kind: r.kind, to: r.to, subject: r.subject, provider: r.provider, providerId: r.providerId, status: r.status, error: r.error, at: r.createdAt })),
    meta: pageMeta(q.page, q.limit, total),
    summary: {
      last24h: Object.fromEntries(last24h.map((x) => [x._id, x.n])) as Partial<Record<'sent' | 'failed' | 'logged', number>>,
      queue: queue.counts.filter((c) => c.channel === 'email'),
      queueFailures: queue.failures.filter((f) => f.channel === 'email'),
    },
  };
}

// ─── Orders & transactions ──────────────────────────────────────────────────

export interface OrderQuery {
  status?: string;
  paymentStatus?: string;
  paymentMethod?: 'cod' | 'online';
  refunds?: boolean;
  q?: string;
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
}

export async function listOrders(q: OrderQuery) {
  const filter: FilterQuery<IOrder> = {};
  if (q.status) filter.status = q.status;
  if (q.paymentStatus) filter.paymentStatus = q.paymentStatus;
  if (q.paymentMethod) filter.paymentMethod = q.paymentMethod;
  if (q.refunds) filter.refundDue = { $gt: 0 };
  if (q.from || q.to) filter.createdAt = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
  if (q.q) {
    const s = q.q.trim();
    const digits = s.replace(/\D/g, '');
    filter.$or = [
      { orderNumber: new RegExp(escapeRegex(s.toUpperCase())) },
      { 'address.name': new RegExp(escapeRegex(s), 'i') },
      ...(digits.length >= 4 ? [{ 'address.phone': new RegExp(escapeRegex(digits.slice(-10))) }] : []),
    ];
  }
  const [rows, total] = await Promise.all([
    Order.find(filter, 'orderNumber customer address.name address.phone address.city groups.farmName groups.status groups.total groups.deliveryMode grandTotal status paymentMethod paymentStatus refundDue refundsSettled createdAt')
      .sort({ createdAt: -1 })
      .skip(skipFor(q.page, q.limit))
      .limit(q.limit)
      .lean(),
    Order.countDocuments(filter),
  ]);
  return {
    items: rows.map((o) => ({
      id: String(o._id), orderNumber: o.orderNumber, customer: { id: String(o.customer), name: o.address.name, phone: o.address.phone, city: o.address.city },
      farms: o.groups.map((g) => ({ name: g.farmName, status: g.status, total: g.total, deliveryMode: g.deliveryMode })),
      total: o.grandTotal, status: o.status, paymentMethod: o.paymentMethod, paymentStatus: o.paymentStatus,
      refundOutstanding: refundOutstanding(o), createdAt: o.createdAt,
    })),
    meta: pageMeta(q.page, q.limit, total),
  };
}

export async function orderDetail(id: string) {
  const order = await Order.findById(id);
  if (!order) throw ApiError.notFound('Order not found');
  const [customer, payments, deliveries, actions] = await Promise.all([
    User.findById(order.customer, 'name phone email status').lean(),
    Payment.find({ order: order._id }).sort({ createdAt: 1 }).lean(),
    Delivery.find({ order: order._id }).populate<{ partner: { user: { name: string; phone?: string } } | null }>({ path: 'partner', select: 'user vehicle', populate: { path: 'user', select: 'name phone' } }).lean(),
    AdminAction.find({ targetType: 'order', targetId: order._id }).sort({ createdAt: -1 }).populate<{ admin: { name: string } }>('admin', 'name').lean(),
  ]);
  return {
    // Admins see everything the customer sees, including delivery codes (for support calls).
    order: forCustomer(order),
    refundOutstanding: refundOutstanding(order),
    refundsSettled: order.refundsSettled ?? [],
    customer: customer && { id: String(customer._id), name: customer.name, phone: customer.phone, email: customer.email, status: customer.status },
    payments: payments.map((p) => ({ id: String(p._id), provider: p.provider, amount: p.amount, status: p.status, providerPaymentId: p.providerPaymentId, paidAt: p.paidAt, createdAt: p.createdAt })),
    deliveries: deliveries.map((d) => ({ group: String(d.group), mode: d.mode, status: d.status, partner: d.partner?.user?.name, partnerPhone: d.partner?.user?.phone, codAmount: d.codAmount, deliveredAt: d.deliveredAt })),
    actions: actions.map((a) => ({ id: String(a._id), action: a.action, note: a.note, by: a.admin?.name, at: a.createdAt, details: a.details })),
  };
}

export async function cancelGroup(adminId: string, orderId: string, groupId: string, note: string) {
  const order = await transitionGroup(orderId, groupId, 'cancelled', { actor: 'admin', note: `Cancelled by Khet Se support: ${note}` });
  const g = order.groups.id(groupId)!;
  await audit(adminId, 'order.group.cancelled', { type: 'order', id: order._id, label: `Order ${order.orderNumber}` }, note, { farm: g.farmName, total: g.total });
  return orderDetail(orderId);
}

export async function recordRefund(adminId: string, orderId: string, input: { amount: number; reference?: string; note?: string }) {
  const order = await Order.findById(orderId);
  if (!order) throw ApiError.notFound('Order not found');
  const outstanding = refundOutstanding(order);
  if (outstanding <= 0) throw ApiError.conflict('Nothing is owed on this order');
  if (input.amount > outstanding + 0.001) throw ApiError.badRequest(`Only ₹${outstanding} is owed on this order`, [{ field: 'amount', message: `At most ₹${outstanding}` }]);
  const entry = { amount: input.amount, reference: input.reference, note: input.note, at: new Date(), by: oid(adminId) };
  // Atomic append: two admins recording the same refund can't both push past what is owed.
  const updated = await Order.findOneAndUpdate({ _id: order._id, __v: order.__v }, { $push: { refundsSettled: entry }, $inc: { __v: 1 } }, { new: true });
  if (!updated) throw ApiError.conflict('This order changed while you were recording the refund. Reload and try again.');
  await audit(adminId, 'order.refund.recorded', { type: 'order', id: order._id, label: `Order ${order.orderNumber}` }, input.note, { amount: input.amount, reference: input.reference });
  return orderDetail(orderId);
}

export async function listPayments(q: { provider?: 'cod' | 'razorpay'; status?: string; page: number; limit: number }) {
  const filter: FilterQuery<unknown> = {};
  if (q.provider) filter.provider = q.provider;
  if (q.status) filter.status = q.status;
  const [rows, total, sums] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1 }).skip(skipFor(q.page, q.limit)).limit(q.limit).populate<{ order: { orderNumber: string; address: { name: string } } | null }>('order', 'orderNumber address.name').lean(),
    Payment.countDocuments(filter),
    Payment.aggregate<{ _id: { provider: string; status: string }; total: number; n: number }>([{ $group: { _id: { provider: '$provider', status: '$status' }, total: { $sum: '$amount' }, n: { $sum: 1 } } }]),
  ]);
  return {
    items: rows.map((p) => ({ id: String(p._id), orderId: String((p.order as unknown as { _id: Types.ObjectId } | null)?._id ?? ''), orderNumber: p.order?.orderNumber, customer: p.order?.address?.name, provider: p.provider, amount: p.amount, status: p.status, providerPaymentId: p.providerPaymentId, paidAt: p.paidAt, createdAt: p.createdAt })),
    totals: sums.map((s) => ({ provider: s._id.provider, status: s._id.status, amount: s.total, count: s.n })),
    meta: pageMeta(q.page, q.limit, total),
  };
}

export async function auditTrail(page: number, limit: number) {
  const [rows, total] = await Promise.all([
    AdminAction.find().sort({ createdAt: -1 }).skip(skipFor(page, limit)).limit(limit).populate<{ admin: { name: string } }>('admin', 'name').lean(),
    AdminAction.countDocuments(),
  ]);
  return { items: rows.map((a) => ({ id: String(a._id), action: a.action, target: a.targetLabel, targetType: a.targetType, targetId: String(a.targetId), note: a.note, details: a.details, by: a.admin?.name, at: a.createdAt })), meta: pageMeta(page, limit, total) };
}
