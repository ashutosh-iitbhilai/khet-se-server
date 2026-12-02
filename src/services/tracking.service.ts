/**
 * Live tracking for the customer: where the person bringing their order is now.
 *
 *   - Khet Se delivery partner: their live location (sent by the partner app while online),
 *     from when they take the job (on the way to the farm) until it is delivered.
 *   - Farmer delivering themself: the location their phone shares from the order page while the
 *     order is out for delivery.
 *
 * Only the order's customer can see it, and only while the order is on its way.
 */
import { distanceM, type LngLat } from '../core/geo';
import { Delivery } from '../models/Delivery';
import { DeliveryPartner } from '../models/DeliveryPartner';
import { Farm } from '../models/Farm';
import { Order } from '../models/Order';
import { toPoint } from '../models/common';
import { ApiError } from '../utils/ApiError';
import { requireFarmer } from './farmer.service';

export const TRACKING = {
  /** Older than this: shown as "last seen …", not live. */
  staleMs: 3 * 60_000,
  /** Rough city speed and road-vs-straight-line factor for the arrival estimate. */
  speedKmh: 20,
  roadFactor: 1.3,
} as const;

const point = (p?: { coordinates: [number, number] } | null): LngLat | null => (p ? { lng: p.coordinates[0], lat: p.coordinates[1] } : null);

/** A farmer delivering an order themself shares where they are. */
export async function shareFarmerLocation(userId: string, orderId: string, groupId: string, loc: { lat: number; lng: number; accuracyM?: number }) {
  const farmer = await requireFarmer(userId);
  const job = await Delivery.findOneAndUpdate(
    { order: orderId, group: groupId, farmer: farmer._id, mode: 'self', status: 'out_for_delivery' },
    { $set: { tracking: { location: toPoint(loc.lng, loc.lat), accuracyM: loc.accuracyM, at: new Date() } } },
  );
  if (!job) throw ApiError.conflict('Location can be shared only while you are delivering this order yourself');
  return { sharing: true };
}

export type TrackingStage = 'to_farm' | 'to_you';

/** For the customer: where their delivery is, how far away, and roughly when it arrives. */
export async function trackingFor(customerId: string, role: string, orderId: string, groupId: string) {
  const order = await Order.findOne(role === 'admin' ? { _id: orderId } : { _id: orderId, customer: customerId }, 'address groups').lean();
  const group = order?.groups.find((g) => String(g._id) === groupId);
  if (!order || !group) throw ApiError.notFound('Order not found');

  const [job, farm] = await Promise.all([
    Delivery.findOne({ order: order._id, group: group._id }).lean(),
    Farm.findById(group.farm, 'name location').lean(),
  ]);
  const drop = point(order.address.location)!;
  const pickup = point(farm?.location);
  const base = { status: group.status, drop, pickup, farmName: group.farmName };

  // Which leg is under way, if any.
  let stage: TrackingStage | null = null;
  if (group.status === 'out_for_delivery') stage = 'to_you';
  else if (job?.mode === 'partner' && job.partner && job.status === 'assigned') stage = 'to_farm';
  if (!job || !stage) return { ...base, available: false as const };

  let at: LngLat | null = null;
  let seenAt: Date | undefined;
  let accuracyM: number | undefined;
  let courier: { name: string; vehicle?: string; by: 'partner' | 'farmer'; phone?: string };
  if (job.mode === 'partner' && job.partner) {
    const p = await DeliveryPartner.findById(job.partner, 'lastLocation lastSeenAt lastAccuracyM vehicle').lean();
    at = point(p?.lastLocation);
    seenAt = p?.lastSeenAt;
    accuracyM = p?.lastAccuracyM;
    courier = { name: group.courier?.name ?? 'Khet Se delivery partner', vehicle: group.courier?.vehicle ?? p?.vehicle, by: 'partner', phone: group.courier?.phone };
  } else {
    at = point(job.tracking?.location);
    seenAt = job.tracking?.at;
    accuracyM = job.tracking?.accuracyM;
    courier = { name: group.farmerName, by: 'farmer', phone: group.farmerPhone };
  }
  if (!at || !seenAt) return { ...base, available: true as const, stage, courier, location: null };

  const target = stage === 'to_farm' && pickup ? pickup : drop;
  const km = distanceM(at, target) / 1000;
  const live = Date.now() - seenAt.getTime() <= TRACKING.staleMs;
  return {
    ...base,
    available: true as const,
    stage,
    courier,
    live,
    location: { ...at, accuracyM },
    updatedAt: seenAt,
    distanceKm: Math.round(km * 10) / 10,
    /** Straight-line distance × road factor at city speed; at least 1 minute. */
    etaMinutes: Math.max(1, Math.round(((km * TRACKING.roadFactor) / TRACKING.speedKmh) * 60)),
  };
}
