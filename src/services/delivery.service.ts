import { Types, type PipelineStage } from 'mongoose';
import { Delivery, type DeliveryDocument, type DeliveryStatus } from '../models/Delivery';
import { DeliveryPartner, type DeliveryPartnerDocument, type Vehicle } from '../models/DeliveryPartner';
import { Farm } from '../models/Farm';
import { Order, type OrderDocument } from '../models/Order';
import { User } from '../models/User';
import { toPoint } from '../models/common';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { pageMeta, skipFor } from '../utils/pagination';
import { requireFarmer } from './farmer.service';
import { forFarmer, transitionGroup } from './order/order.service';
import { deliveryRequested } from '../modules/notifications';
import { ensurePartner } from '../models/DeliveryPartner';
import { ACTIVE, DISPATCH, afterSkip, dispatch, kmBetween, offerWaitingJobsTo, payoutFor } from './dispatch.service';

// ─── Partner profile ────────────────────────────────────────────────────────
//
// Delivery partners (role "delivery") take the jobs farmers hand to Khet Se. They are offered
// jobs by dispatch.service once an admin has approved them and while they are online with a fresh
// location. Admins can also deliver: they see every open job and can take any of them.

export type Role = 'customer' | 'farmer' | 'delivery' | 'admin';

/** Partner profile for a delivery partner or an admin; created on first use. */
export async function ensurePartnerForUser(userId: string | Types.ObjectId) {
  return ensurePartner(userId);
}

async function requirePartner(userId: string): Promise<DeliveryPartnerDocument> {
  return ensurePartner(userId);
}

const fresh = (p: { isOnline: boolean; lastSeenAt?: Date }) => p.isOnline && !!p.lastSeenAt && Date.now() - p.lastSeenAt.getTime() <= DISPATCH.freshLocationMs;

function profileView(p: DeliveryPartnerDocument) {
  const [lng, lat] = p.baseLocation?.coordinates ?? [];
  const [llng, llat] = p.lastLocation?.coordinates ?? [];
  return {
    id: String(p._id),
    vehicle: p.vehicle,
    base: p.baseLocation ? { lng, lat, label: p.baseLabel ?? '' } : null,
    approved: Boolean(p.approvedAt),
    online: p.isOnline,
    /** Online and the phone sent a location recently, so offers can reach them. */
    reachable: fresh(p),
    lastSeenAt: p.lastSeenAt,
    location: p.lastLocation ? { lng: llng, lat: llat, accuracyM: p.lastAccuracyM } : null,
    maxActiveJobs: p.maxActiveJobs,
  };
}

export async function getProfile(userId: string) {
  return profileView(await requirePartner(userId));
}

export interface ProfileInput {
  vehicle?: Vehicle;
  base?: { lng: number; lat: number; label?: string } | null;
}

export async function updateProfile(userId: string, input: ProfileInput) {
  const partner = await requirePartner(userId);
  if (input.vehicle) partner.vehicle = input.vehicle;
  if (input.base === null) {
    partner.baseLocation = undefined;
    partner.baseLabel = undefined;
  } else if (input.base) {
    partner.baseLocation = toPoint(input.base.lng, input.base.lat);
    partner.baseLabel = input.base.label;
  }
  await partner.save();
  return profileView(partner);
}

export interface LiveLocation {
  lat: number;
  lng: number;
  accuracyM?: number;
}

/**
 * Going online (with the phone's location) or offline. Coming online also brings any job nearby
 * that is still waiting after every dispatch wave.
 */
export async function setPresence(userId: string, input: { online: boolean; location?: LiveLocation }) {
  const partner = await requirePartner(userId);
  if (input.online && !input.location) throw ApiError.badRequest('Share your location to go online', [{ field: 'location', message: 'Required' }]);
  partner.isOnline = input.online;
  if (input.location) {
    partner.lastLocation = toPoint(input.location.lng, input.location.lat);
    partner.lastAccuracyM = input.location.accuracyM;
    partner.lastSeenAt = new Date();
  }
  await partner.save();
  if (partner.isOnline && partner.approvedAt && partner.lastLocation && (await hasRoom(partner))) await offerWaitingJobsTo(partner._id, partner.lastLocation);
  return profileView(partner);
}

/** Live location while online (sent every ~20 s by the partner app). */
export async function updateLocation(userId: string, loc: LiveLocation) {
  const partner = await DeliveryPartner.findOneAndUpdate(
    { user: userId, isOnline: true },
    { $set: { lastLocation: toPoint(loc.lng, loc.lat), lastAccuracyM: loc.accuracyM, lastSeenAt: new Date() } },
    { new: true },
  );
  if (!partner) throw ApiError.conflict('Go online first');
  return profileView(partner);
}

async function activeCount(partnerId: Types.ObjectId) {
  return Delivery.countDocuments({ partner: partnerId, status: { $in: ACTIVE } });
}
async function hasRoom(partner: DeliveryPartnerDocument) {
  return (await activeCount(partner._id)) < partner.maxActiveJobs;
}

/** Start of today in India (orders and cash are counted per Indian calendar day). */
function startOfIndianDay(now = new Date()) {
  const IST = 330 * 60_000;
  const d = new Date(now.getTime() + IST);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - IST);
}

/** Khet Se deliveries are the ones a farmer handed over (mode "partner"). */
const OURS = { mode: 'partner' } as const;

/**
 * Numbers for the delivery pages. A partner sees their own day (deliveries, earnings, cash to
 * hand in); an admin also sees the whole team's.
 */
export async function overview(userId: string, role: Role = 'admin') {
  const partner = await requirePartner(userId);
  const today = startOfIndianDay();
  const mineToday = { ...OURS, partner: partner._id, status: 'delivered', deliveredAt: { $gte: today } };
  const [openOffers, myActive, [mine]] = await Promise.all([
    Delivery.countDocuments({ ...OURS, status: 'requested', partner: null, offers: { $elemMatch: { partner: partner._id, response: null } } }),
    Delivery.countDocuments({ ...OURS, partner: partner._id, status: { $in: ACTIVE } }),
    Delivery.aggregate<{ jobs: number; km: number; earned: number; cash: number }>([
      { $match: mineToday },
      { $group: { _id: null, jobs: { $sum: 1 }, km: { $sum: '$distanceKm' }, earned: { $sum: { $ifNull: ['$payout', 0] } }, cash: { $sum: { $ifNull: ['$codAmount', 0] } } } },
    ]),
  ]);
  const personal = {
    profile: profileView(partner),
    openOffers,
    myActiveJobs: myActive,
    myToday: { jobs: mine?.jobs ?? 0, km: Math.round((mine?.km ?? 0) * 10) / 10, earned: mine?.earned ?? 0, cash: mine?.cash ?? 0 },
  };
  if (role !== 'admin') return personal;

  const [open, active, [todayStats], [cash], online] = await Promise.all([
    Delivery.countDocuments({ ...OURS, status: 'requested' }),
    Delivery.countDocuments({ ...OURS, status: { $in: ACTIVE } }),
    Delivery.aggregate([
      { $match: { ...OURS, status: 'delivered', deliveredAt: { $gte: today } } },
      { $group: { _id: null, jobs: { $sum: 1 }, km: { $sum: '$distanceKm' } } },
    ]),
    // Cash collected on COD deliveries today, to be counted in.
    Delivery.aggregate([
      { $match: { ...OURS, status: 'delivered', deliveredAt: { $gte: today }, codAmount: { $gt: 0 } } },
      { $group: { _id: null, amount: { $sum: '$codAmount' } } },
    ]),
    DeliveryPartner.countDocuments({ isOnline: true, approvedAt: { $ne: null }, lastSeenAt: { $gte: new Date(Date.now() - DISPATCH.freshLocationMs) } }),
  ]);
  return {
    ...personal,
    openJobs: open,
    activeJobs: active,
    partnersOnline: online,
    today: { jobs: todayStats?.jobs ?? 0, km: Math.round((todayStats?.km ?? 0) * 10) / 10, cash: cash?.amount ?? 0, myCash: personal.myToday.cash },
  };
}

// ─── Job views ──────────────────────────────────────────────────────────────

type JobDoc = DeliveryDocument | (Record<string, unknown> & { _id: Types.ObjectId });

/** Loads the farms and orders a page of jobs refers to, in two queries. */
async function context(jobs: JobDoc[]) {
  const d = jobs as unknown as { farm: Types.ObjectId; order: Types.ObjectId }[];
  const [farms, orders] = await Promise.all([
    Farm.find({ _id: { $in: d.map((j) => j.farm) } }, 'name address location').lean(),
    Order.find({ _id: { $in: d.map((j) => j.order) } }, 'orderNumber address groups paymentMethod').lean(),
  ]);
  return { farms: new Map(farms.map((f) => [String(f._id), f])), orders: new Map(orders.map((o) => [String(o._id), o])) };
}

function jobView(
  job: JobDoc,
  ctx: Awaited<ReturnType<typeof context>>,
  opts: { full: boolean; pickupDistanceKm?: number; contacts?: boolean; me?: Types.ObjectId; admin?: boolean },
) {
  // Phone numbers only while the job is in progress; not on the board, not in history.
  const contacts = opts.full && opts.contacts !== false;
  const j = job as unknown as {
    _id: Types.ObjectId; order: Types.ObjectId; group: Types.ObjectId; farm: Types.ObjectId; status: DeliveryStatus; partner?: Types.ObjectId | null;
    distanceKm: number; payout?: number; codAmount?: number; scheduledFor: Date; requestedAt?: Date; assignedAt?: Date;
    wave?: number; offers?: { partner: Types.ObjectId; response: string | null; at: Date; distanceKm: number }[];
    outAt?: Date; deliveredAt?: Date; pickupLocation?: { coordinates: [number, number] }; dropLocation?: { coordinates: [number, number] };
  };
  const farm = ctx.farms.get(String(j.farm));
  const order = ctx.orders.get(String(j.order));
  const group = order?.groups.find((g) => String(g._id) === String(j.group));
  const [plng, plat] = j.pickupLocation?.coordinates ?? farm?.location?.coordinates ?? [0, 0];
  const [dlng, dlat] = j.dropLocation?.coordinates ?? order?.address.location.coordinates ?? [0, 0];

  return {
    id: String(j._id),
    status: j.status,
    orderNumber: order?.orderNumber ?? '',
    codAmount: j.codAmount ?? 0,
    /** What the partner earns for this delivery (₹). */
    payout: j.payout ?? payoutFor(j.distanceKm),
    /** For admins: how far dispatch has got. */
    dispatch: opts.admin
      ? {
          wave: j.wave ?? 0,
          offered: j.offers?.length ?? 0,
          skipped: j.offers?.filter((o) => o.response === 'skipped').length ?? 0,
        }
      : undefined,
    /** Who on the team has it, and whether that is the viewer. */
    courierName: j.partner ? ((group as { courier?: { name?: string } } | undefined)?.courier?.name ?? null) : null,
    mine: Boolean(j.partner && opts.me && String(j.partner) === String(opts.me)),
    tripKm: j.distanceKm,
    pickupDistanceKm: opts.pickupDistanceKm,
    scheduledFor: j.scheduledFor,
    requestedAt: j.requestedAt,
    assignedAt: j.assignedAt,
    pickedUpAt: j.outAt,
    deliveredAt: j.deliveredAt,
    itemCount: group?.items.length ?? 0,
    items: opts.full ? (group?.items ?? []).map((i: { productName: string; quantity: number; unit: string; packSizeGrams?: number }) => ({ name: i.productName, quantity: i.quantity, unit: i.unit, packSizeGrams: i.packSizeGrams })) : undefined,
    pickup: {
      farmName: farm?.name ?? group?.farmName ?? '',
      area: [farm?.address?.village, farm?.address?.district].filter(Boolean).join(', '),
      location: { lng: plng, lat: plat },
      // Contact details and exact addresses only once the job is yours.
      line1: opts.full ? farm?.address?.line1 : undefined,
      farmerName: opts.full ? group?.farmerName : undefined,
      farmerPhone: contacts ? group?.farmerPhone : undefined,
    },
    drop: {
      area: [order?.address.landmark, order?.address.city, order?.address.pincode].filter(Boolean).join(', '),
      location: opts.full ? { lng: dlng, lat: dlat } : undefined,
      name: opts.full ? order?.address.name : undefined,
      phone: contacts ? order?.address.phone : undefined,
      line1: opts.full ? order?.address.line1 : undefined,
    },
  };
}

/** Admins: every delivery farmers handed to Khet Se that nobody has taken yet; nearest pickup first when a base is set. */
export async function availableJobs(userId: string, page: number, limit: number) {
  const partner = await requirePartner(userId);
  if (partner.baseLocation) {
    const pipeline: PipelineStage[] = [
      { $geoNear: { near: partner.baseLocation, key: 'pickupLocation', distanceField: 'pickupDistanceM', spherical: true, query: { ...OURS, status: 'requested' } } },
      { $facet: { items: [{ $skip: skipFor(page, limit) }, { $limit: limit }], total: [{ $count: 'n' }] } },
    ];
    const [res] = await Delivery.aggregate<{ items: (JobDoc & { pickupDistanceM: number })[]; total: { n: number }[] }>(pipeline);
    const ctx = await context(res!.items);
    return {
      items: res!.items.map((j) => jobView(j, ctx, { full: true, pickupDistanceKm: Math.round(j.pickupDistanceM / 100) / 10, me: partner._id, admin: true })),
      meta: pageMeta(page, limit, res!.total[0]?.n ?? 0),
    };
  }
  const filter = { ...OURS, status: 'requested' };
  const [jobs, total] = await Promise.all([
    Delivery.find(filter).sort({ scheduledFor: 1, requestedAt: 1 }).skip(skipFor(page, limit)).limit(limit),
    Delivery.countDocuments(filter),
  ]);
  const ctx = await context(jobs);
  return { items: jobs.map((j) => jobView(j, ctx, { full: true, me: partner._id, admin: true })), meta: pageMeta(page, limit, total) };
}

/**
 * A partner's offers: jobs offered to them that are still open (best first), and recent ones
 * that someone else took or the farmer withdrew, so the app can show "taken" instead of the job
 * silently disappearing.
 */
export async function offers(userId: string) {
  const partner = await requirePartner(userId);
  const mine = { $elemMatch: { partner: partner._id, response: null } };
  const [open, gone] = await Promise.all([
    Delivery.find({ ...OURS, status: 'requested', partner: null, offers: mine }).sort({ requestedAt: 1 }).limit(30),
    // Not limited to Khet Se jobs: a withdrawn request goes back to "farmer delivers".
    Delivery.find({
      offers: mine,
      $or: [{ status: { $ne: 'requested' } }, { partner: { $ne: null } }, { mode: 'self' }],
      updatedAt: { $gte: new Date(Date.now() - DISPATCH.takenVisibleMs) },
    })
      .sort({ updatedAt: -1 })
      .limit(10),
  ]);
  const ctx = await context([...open, ...gone]);
  const here = partner.lastLocation;
  const view = (j: DeliveryDocument) => {
    const v = jobView(j, ctx, { full: false, me: partner._id });
    const offer = j.offers.find((o) => String(o.partner) === String(partner._id));
    return {
      ...v,
      // Distance from where the partner is now (falls back to when the offer was made).
      pickupDistanceKm: here && j.pickupLocation ? kmBetween(here, j.pickupLocation) : offer?.distanceKm,
      offeredAt: offer?.at,
    };
  };
  return {
    open: open.map(view).sort((a, b) => (a.pickupDistanceKm ?? 99) - (b.pickupDistanceKm ?? 99)),
    gone: gone.map((j) => ({
      ...view(j),
      // "taken": another partner (or an admin) has it; "withdrawn": the farmer or customer cancelled.
      outcome: j.partner && String(j.partner) !== String(partner._id) ? ('taken' as const) : ('withdrawn' as const),
    })),
  };
}

const VIEWS: Record<'active' | 'completed', DeliveryStatus[]> = {
  active: ['assigned', 'out_for_delivery'],
  completed: ['delivered', 'cancelled'],
};

/** In progress or finished Khet Se deliveries, for the whole team (or only the viewer's). */
export async function myJobs(userId: string, view: 'active' | 'completed', page: number, limit: number, onlyMine = false, role: Role = 'admin') {
  const partner = await requirePartner(userId);
  // A partner only ever sees their own deliveries; admins see the whole team's.
  if (role !== 'admin') onlyMine = true;
  const filter = { ...OURS, status: { $in: VIEWS[view] }, ...(onlyMine ? { partner: partner._id } : view === 'completed' ? { partner: { $ne: null } } : {}) };
  const [jobs, total] = await Promise.all([
    Delivery.find(filter)
      .sort(view === 'active' ? { assignedAt: 1 } : { updatedAt: -1 })
      .skip(skipFor(page, limit))
      .limit(limit),
    Delivery.countDocuments(filter),
  ]);
  const ctx = await context(jobs);
  return { items: jobs.map((j) => jobView(j, ctx, { full: true, contacts: view === 'active', me: partner._id, admin: role === 'admin' })), meta: pageMeta(page, limit, total) };
}

async function jobFor(jobId: string) {
  const job = await Delivery.findOne({ _id: jobId, ...OURS });
  if (!job) throw ApiError.notFound('Delivery not found');
  return job;
}

async function oneJob(job: DeliveryDocument, me?: Types.ObjectId) {
  return jobView(job, await context([job]), { full: true, me });
}

// ─── Partner and admin actions ──────────────────────────────────────────────

/** Puts the courier on the order (the customer and farmer see who is coming). */
async function setCourier(job: DeliveryDocument, userId: string, partner: DeliveryPartnerDocument) {
  const user = await User.findById(userId, 'name phone');
  const courier = { partner: partner._id, name: user?.name ?? 'Khet Se', phone: user?.phone, vehicle: partner.vehicle };
  const updated = await Order.updateOne(
    { _id: job.order, groups: { $elemMatch: { _id: job.group, status: { $in: ['accepted', 'packed'] } } } },
    { $set: { 'groups.$.courier': courier } },
  );
  return updated.modifiedCount > 0;
}

/** Why a job could not be taken, as a clear message. */
async function takeRefusal(jobId: string, me: Types.ObjectId) {
  const job = await Delivery.findById(jobId, 'status partner offers mode').lean();
  if (!job) return ApiError.notFound('Delivery not found');
  if (job.partner && String(job.partner) !== String(me)) return new ApiError(409, 'TAKEN', 'Another delivery partner has already taken this delivery.');
  if (job.status !== 'requested' || job.mode !== 'partner') return new ApiError(409, 'WITHDRAWN', 'This delivery was withdrawn by the farmer, or the order was cancelled.');
  return new ApiError(403, 'NOT_OFFERED', 'This delivery was not offered to you.');
}

/**
 * Takes a job. A partner can take a job offered to them; an admin can take any open job. One
 * atomic update decides: the first to accept gets it, everyone else is told it was taken.
 */
export async function acceptJob(userId: string, jobId: string, role: Role = 'admin') {
  const partner = await requirePartner(userId);
  if (role !== 'admin') {
    if (!partner.approvedAt) throw ApiError.forbidden('Your delivery partner account is waiting for approval by the Khet Se team.');
    if (!(await hasRoom(partner))) throw ApiError.conflict(`You already have ${partner.maxActiveJobs} deliveries in progress. Finish one first.`);
  }
  const now = new Date();
  const filter =
    role === 'admin'
      ? { _id: jobId, ...OURS, status: 'requested', partner: null }
      : { _id: jobId, ...OURS, status: 'requested', partner: null, offers: { $elemMatch: { partner: partner._id, response: null } } };
  const set: Record<string, unknown> = { status: 'assigned', partner: partner._id, assignedAt: now, nextWaveAt: null };
  if (role !== 'admin') Object.assign(set, { 'offers.$.response': 'accepted', 'offers.$.respondedAt': now });
  const job = await Delivery.findOneAndUpdate(filter, { $set: set }, { new: true });
  if (!job) throw await takeRefusal(jobId, partner._id);

  if (!(await setCourier(job, userId, partner))) {
    // The farmer cancelled the order between the request and this accept.
    await Delivery.updateOne({ _id: job._id }, { $set: { status: 'cancelled' } });
    throw new ApiError(409, 'WITHDRAWN', 'This order was cancelled by the farmer');
  }
  logger.info(`Delivery ${job._id} taken by ${role} ${userId}`);
  return oneJob(job, partner._id);
}

/** A partner passes on an offer. When everyone offered has answered, the next wave goes out at once. */
export async function skipJob(userId: string, jobId: string) {
  const partner = await requirePartner(userId);
  const res = await Delivery.updateOne(
    { _id: jobId, ...OURS, offers: { $elemMatch: { partner: partner._id, response: null } } },
    { $set: { 'offers.$.response': 'skipped', 'offers.$.respondedAt': new Date() } },
  );
  if (!res.matchedCount) throw ApiError.notFound('No open offer for this delivery');
  await afterSkip(jobId);
  return { skipped: true };
}

async function jobForActor(jobId: string, userId: string, role: Role) {
  const job = await jobFor(jobId);
  if (role !== 'admin') {
    const partner = await requirePartner(userId);
    if (String(job.partner) !== String(partner._id)) throw ApiError.notFound('Delivery not found');
  }
  return job;
}

/**
 * Gives a taken job back before pickup (a partner their own; an admin any). It is offered again
 * at once to partners who haven't seen it yet, starting from the closest circle.
 */
export async function releaseJob(userId: string, jobId: string, role: Role = 'admin') {
  await jobForActor(jobId, userId, role);
  const job = await Delivery.findOneAndUpdate(
    { _id: jobId, ...OURS, status: 'assigned' },
    { $set: { status: 'requested', partner: null, wave: 0, nextWaveAt: null }, $unset: { assignedAt: 1 } },
    { new: true },
  );
  if (!job) throw ApiError.conflict('Only deliveries that have not been picked up can be given back');
  if (job.offers.some((o) => o.response === 'accepted')) {
    await Delivery.updateOne({ _id: job._id, 'offers.response': 'accepted' }, { $set: { 'offers.$.response': 'released', 'offers.$.respondedAt': new Date() } });
  }
  await Order.updateOne({ _id: job.order, 'groups._id': job.group }, { $unset: { 'groups.$.courier': 1 } });
  await dispatch(job._id, { force: true });
  return { released: true };
}

export async function pickUp(userId: string, jobId: string, role: Role = 'admin') {
  const job = await jobForActor(jobId, userId, role);
  if (job.status !== 'assigned' || !job.partner) throw ApiError.conflict('Take this delivery before picking it up');
  // Admins work as a team: whoever is at the farm can pick it up for the one who took it.
  await transitionGroup(String(job.order), String(job.group), 'out_for_delivery', { actor: 'delivery', partnerId: job.partner });
  return oneJob((await Delivery.findById(job._id))!, (await requirePartner(userId))._id);
}

export async function deliver(userId: string, jobId: string, code: string, role: Role = 'admin') {
  const job = await jobForActor(jobId, userId, role);
  if (job.status !== 'out_for_delivery' || !job.partner) throw ApiError.conflict('Pick up this delivery before marking it delivered');
  await transitionGroup(String(job.order), String(job.group), 'delivered', { actor: 'delivery', partnerId: job.partner, code });
  return oneJob((await Delivery.findById(job._id))!, (await requirePartner(userId))._id);
}

// ─── Farmer actions ─────────────────────────────────────────────────────────

async function farmerGroup(userId: string, orderId: string, groupId: string) {
  const farmer = await requireFarmer(userId);
  const order = await Order.findById(orderId);
  const group = order?.groups.id(groupId);
  if (!order || !group || String(group.farmer) !== String(farmer._id)) throw ApiError.notFound('Order not found');
  return { farmer, order, group };
}

/** The farmer asks Khet Se to deliver instead of delivering themself. */
export async function requestPartner(userId: string, orderId: string, groupId: string) {
  const { farmer, order, group } = await farmerGroup(userId, orderId, groupId);
  if (!['accepted', 'packed'].includes(group.status)) throw ApiError.conflict('Accept the order before asking Khet Se to deliver it');
  if (group.deliveryMode === 'partner') throw ApiError.conflict('Khet Se delivery has already been requested');

  const farm = await Farm.findById(group.farm, 'location');
  if (!farm) throw ApiError.notFound('Farm not found');

  const job = await Delivery.findOneAndUpdate(
    { order: order._id, group: group._id, status: 'scheduled' },
    {
      $set: {
        mode: 'partner',
        status: 'requested',
        partner: null,
        requestedAt: new Date(),
        pickupLocation: farm.location,
        dropLocation: order.address.location,
        codAmount: order.paymentMethod === 'cod' && !group.paymentCollected ? group.total : 0,
        payout: payoutFor(group.distanceKm),
        // A fresh dispatch: nobody has been offered this request yet.
        offers: [],
        wave: 0,
        nextWaveAt: null,
      },
    },
    { new: true },
  );
  if (!job) throw ApiError.conflict('This delivery can no longer be handed to Khet Se');

  const updated = await Order.findOneAndUpdate(
    { _id: order._id, groups: { $elemMatch: { _id: group._id, status: { $in: ['accepted', 'packed'] } } } },
    { $set: { 'groups.$.deliveryMode': 'partner' } },
    { new: true },
  );
  if (!updated) {
    await Delivery.updateOne({ _id: job._id }, { $set: { status: 'cancelled' } });
    throw ApiError.conflict('This order was cancelled');
  }
  logger.info(`Order ${order.orderNumber}: farmer asked Khet Se to deliver`);
  deliveryRequested(updated as OrderDocument, String(group._id));
  // First wave of offers to the closest partners, straight away.
  await dispatch(job._id, { force: true }).catch((err) => logger.error(`Dispatch of delivery ${job._id} failed; the sweep will retry`, err));
  return forFarmer(updated as OrderDocument, String(farmer._id));
}

/** Withdraws the request while nobody at Khet Se has taken it; the farmer delivers it again. */
export async function cancelPartnerRequest(userId: string, orderId: string, groupId: string) {
  const { farmer, order, group } = await farmerGroup(userId, orderId, groupId);
  const job = await Delivery.findOneAndUpdate(
    { order: order._id, group: group._id, status: 'requested', partner: null },
    { $set: { mode: 'self', status: 'scheduled' }, $unset: { requestedAt: 1, payout: 1, codAmount: 1 } },
  );
  if (!job) throw ApiError.conflict('Khet Se has already taken this delivery. Call us to change plans.');
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, 'groups._id': group._id },
    { $set: { 'groups.$.deliveryMode': 'self' } },
    { new: true },
  );
  return forFarmer(updated as OrderDocument, String(farmer._id));
}
