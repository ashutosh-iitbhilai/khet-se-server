/**
 * Admin analytics: where customers order from (for choosing warehouse locations), how many
 * people use the app, and the order workload. Read-only; everything is computed from orders,
 * users, sessions and farms on request.
 *
 * Demand counts orders that were not cancelled outright, by their delivery address. Days and
 * hours are in India time.
 */
import { distanceM, type LngLat } from '../core/geo';
import { Farm } from '../models/Farm';
import { Order } from '../models/Order';
import { Session } from '../models/Session';
import { User } from '../models/User';

const DAY = 86_400_000;
const TZ = 'Asia/Kolkata';
export const ANALYTICS_RANGES = [7, 30, 90, 365] as const;
const OPEN = ['pending', 'accepted', 'packed', 'out_for_delivery'] as const;
/** A warehouse this close covers a delivery. */
const COVER_KM = 10;
/** Farms this close to a warehouse could supply it. */
const SUPPLY_KM = 15;

/** One ~1 km square of delivery addresses (coordinates rounded to 2 decimals). */
export interface DemandCell {
  lat: number;
  lng: number;
  orders: number;
  value: number;
  customers: number;
  area: string;
}

export interface WarehouseSpot {
  lat: number;
  lng: number;
  /** Area name of the busiest square it serves. */
  area: string;
  orders: number;
  share: number;
  ordersPerDay: number;
  value: number;
  /** Order-weighted average straight-line distance to its deliveries. */
  avgKm: number;
  farthestKm: number;
  /** Share of its orders within COVER_KM. */
  withinCoverKm: number;
  farmsNearby: number;
}

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const km = (a: LngLat, b: LngLat) => distanceM(a, b) / 1000;

/**
 * Weighted k-means over demand squares, weight = orders. Starts from the busiest square, then
 * repeatedly the square that is heaviest and farthest from the chosen ones (deterministic, so the
 * page shows the same answer every time for the same data).
 */
export function clusterDemand(cells: DemandCell[], k: number): { center: LngLat; members: DemandCell[] }[] {
  if (!cells.length) return [];
  k = Math.min(k, cells.length);
  const centers: LngLat[] = [];
  const first = cells.reduce((a, b) => (b.orders > a.orders ? b : a));
  centers.push({ lat: first.lat, lng: first.lng });
  while (centers.length < k) {
    let best = cells[0]!;
    let bestScore = -1;
    for (const c of cells) {
      const d = Math.min(...centers.map((x) => km(x, c)));
      const score = c.orders * d * d;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    centers.push({ lat: best.lat, lng: best.lng });
  }

  let groups: DemandCell[][] = [];
  for (let iter = 0; iter < 30; iter++) {
    groups = centers.map(() => []);
    for (const c of cells) {
      let at = 0;
      let bestD = Infinity;
      centers.forEach((x, i) => {
        const d = km(x, c);
        if (d < bestD) {
          bestD = d;
          at = i;
        }
      });
      groups[at]!.push(c);
    }
    let moved = 0;
    groups.forEach((g, i) => {
      if (!g.length) return;
      const w = g.reduce((s, c) => s + c.orders, 0);
      const next = { lat: g.reduce((s, c) => s + c.lat * c.orders, 0) / w, lng: g.reduce((s, c) => s + c.lng * c.orders, 0) / w };
      moved = Math.max(moved, km(next, centers[i]!));
      centers[i] = next;
    });
    if (moved < 0.01) break;
  }
  return centers.map((center, i) => ({ center, members: groups[i] ?? [] })).filter((g) => g.members.length);
}

async function warehouseOptions(cells: DemandCell[], days: number, maxK = 4) {
  const total = cells.reduce((s, c) => s + c.orders, 0);
  const options: { count: number; spots: WarehouseSpot[]; avgKm: number; withinCoverKm: number }[] = [];
  for (let k = 1; k <= Math.min(maxK, cells.length); k++) {
    const spots: WarehouseSpot[] = [];
    for (const { center, members } of clusterDemand(cells, k)) {
      const orders = members.reduce((s, c) => s + c.orders, 0);
      const dist = members.map((c) => ({ d: km(center, c), w: c.orders }));
      const farmsNearby = await Farm.countDocuments({
        isActive: true,
        location: { $geoWithin: { $centerSphere: [[center.lng, center.lat], SUPPLY_KM / 6378.1] } },
      });
      spots.push({
        lat: round(center.lat, 5),
        lng: round(center.lng, 5),
        area: members.reduce((a, b) => (b.orders > a.orders ? b : a)).area,
        orders,
        share: round(orders / total, 3),
        ordersPerDay: round(orders / days, 2),
        value: round(members.reduce((s, c) => s + c.value, 0), 2),
        avgKm: round(dist.reduce((s, x) => s + x.d * x.w, 0) / orders),
        farthestKm: round(Math.max(...dist.map((x) => x.d))),
        withinCoverKm: round(dist.filter((x) => x.d <= COVER_KM).reduce((s, x) => s + x.w, 0) / orders, 3),
        farmsNearby,
      });
    }
    spots.sort((a, b) => b.orders - a.orders);
    options.push({
      count: k,
      spots,
      avgKm: round(spots.reduce((s, x) => s + x.avgKm * x.orders, 0) / total),
      withinCoverKm: round(spots.reduce((s, x) => s + x.withinCoverKm * x.orders, 0) / total, 3),
    });
  }
  return options;
}

/** Distinct users of a role with a session used since `since` (i.e. who opened the app). */
async function activeUsers(since: Date) {
  const rows = await Session.aggregate<{ _id: string; n: number }>([
    { $match: { lastUsedAt: { $gte: since } } },
    { $group: { _id: '$user' } },
    // Plain localField lookup (no sub-pipeline), so it also runs on MongoDB 4.4.
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u' } },
    { $unwind: '$u' },
    { $group: { _id: '$u.role', n: { $sum: 1 } } },
  ]);
  const of = (role: string) => rows.find((r) => r._id === role)?.n ?? 0;
  return { customers: of('customer'), farmers: of('farmer') };
}

const dayKey = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

export async function analytics(days: number) {
  const now = new Date();
  const since = new Date(now.getTime() - days * DAY);
  const inRange = { createdAt: { $gte: since }, status: { $ne: 'cancelled' } };
  const point = {
    lng: { $arrayElemAt: ['$address.location.coordinates', 0] },
    lat: { $arrayElemAt: ['$address.location.coordinates', 1] },
  };

  const [cellRows, areaRows, totals, customerCounts, newCustomers, buyers, daily, signups, grid, openNow, timing, busyFarms, active1, active7, active30] = await Promise.all([
    Order.aggregate<DemandCell & { _id: { lat: number; lng: number }; city: string; pincode: string }>([
      { $match: inRange },
      { $project: { ...point, grandTotal: 1, customer: 1, city: '$address.city', pincode: '$address.pincode' } },
      {
        $group: {
          _id: { lat: { $round: ['$lat', 2] }, lng: { $round: ['$lng', 2] } },
          orders: { $sum: 1 },
          value: { $sum: '$grandTotal' },
          customers: { $addToSet: '$customer' },
          city: { $first: '$city' },
          pincode: { $first: '$pincode' },
        },
      },
      { $project: { orders: 1, value: 1, city: 1, pincode: 1, customers: { $size: '$customers' } } },
      { $sort: { orders: -1 } },
      { $limit: 3000 },
    ]),
    Order.aggregate<{ _id: string; city: string; orders: number; value: number; customers: number; lat: number; lng: number }>([
      { $match: inRange },
      { $project: { ...point, grandTotal: 1, customer: 1, city: '$address.city', pincode: '$address.pincode' } },
      {
        $group: {
          _id: '$pincode',
          city: { $first: '$city' },
          orders: { $sum: 1 },
          value: { $sum: '$grandTotal' },
          customers: { $addToSet: '$customer' },
          lat: { $avg: '$lat' },
          lng: { $avg: '$lng' },
        },
      },
      { $project: { city: 1, orders: 1, value: 1, lat: 1, lng: 1, customers: { $size: '$customers' } } },
      { $sort: { orders: -1, value: -1 } },
      { $limit: 25 },
    ]),
    Order.aggregate<{ _id: null; orders: number; value: number }>([{ $match: inRange }, { $group: { _id: null, orders: { $sum: 1 }, value: { $sum: '$grandTotal' } } }]),
    User.countDocuments({ role: 'customer' }),
    User.countDocuments({ role: 'customer', createdAt: { $gte: since } }),
    Order.aggregate<{ _id: unknown; n: number }>([{ $match: inRange }, { $group: { _id: '$customer', n: { $sum: 1 } } }]),
    Order.aggregate<{ _id: string; orders: number; value: number; buyers: number }>([
      { $match: inRange },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TZ } },
          orders: { $sum: 1 },
          value: { $sum: '$grandTotal' },
          buyers: { $addToSet: '$customer' },
        },
      },
      { $project: { orders: 1, value: 1, buyers: { $size: '$buyers' } } },
    ]),
    User.aggregate<{ _id: string; n: number }>([
      { $match: { role: 'customer', createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TZ } }, n: { $sum: 1 } } },
    ]),
    // 1 = Sunday … 7 = Saturday (MongoDB), hour 0–23.
    Order.aggregate<{ _id: { d: number; h: number }; n: number }>([
      { $match: inRange },
      { $group: { _id: { d: { $dayOfWeek: { date: '$createdAt', timezone: TZ } }, h: { $hour: { date: '$createdAt', timezone: TZ } } }, n: { $sum: 1 } } },
    ]),
    Order.aggregate<{ _id: string; n: number }>([
      { $match: { 'groups.status': { $in: OPEN } } },
      { $unwind: '$groups' },
      { $match: { 'groups.status': { $in: OPEN } } },
      { $group: { _id: '$groups.status', n: { $sum: 1 } } },
    ]),
    // Hours from order to the farmer accepting, and to delivery.
    Order.aggregate<{ _id: null; acceptH: number | null; accepted: number; deliverH: number | null; delivered: number }>([
      { $match: { createdAt: { $gte: since } } },
      { $unwind: '$groups' },
      {
        $project: {
          created: '$createdAt',
          acc: { $first: { $filter: { input: '$groups.history', cond: { $eq: ['$$this.status', 'accepted'] } } } },
          del: { $first: { $filter: { input: '$groups.history', cond: { $eq: ['$$this.status', 'delivered'] } } } },
        },
      },
      {
        $project: {
          a: { $cond: [{ $ifNull: ['$acc', false] }, { $divide: [{ $subtract: ['$acc.at', '$created'] }, 3_600_000] }, null] },
          d: { $cond: [{ $ifNull: ['$del', false] }, { $divide: [{ $subtract: ['$del.at', '$created'] }, 3_600_000] }, null] },
        },
      },
      {
        $group: {
          _id: null,
          acceptH: { $avg: '$a' },
          accepted: { $sum: { $cond: [{ $ne: ['$a', null] }, 1, 0] } },
          deliverH: { $avg: '$d' },
          delivered: { $sum: { $cond: [{ $ne: ['$d', null] }, 1, 0] } },
        },
      },
    ]),
    Order.aggregate<{ _id: string; open: number; waiting: number }>([
      { $match: { 'groups.status': { $in: OPEN } } },
      { $unwind: '$groups' },
      { $match: { 'groups.status': { $in: OPEN } } },
      { $group: { _id: '$groups.farmName', open: { $sum: 1 }, waiting: { $sum: { $cond: [{ $eq: ['$groups.status', 'pending'] }, 1, 0] } } } },
      { $sort: { open: -1 } },
      { $limit: 5 },
    ]),
    activeUsers(new Date(now.getTime() - DAY)),
    activeUsers(new Date(now.getTime() - 7 * DAY)),
    activeUsers(new Date(now.getTime() - 30 * DAY)),
  ]);

  const cells: DemandCell[] = cellRows.map((c) => ({
    lat: c._id.lat,
    lng: c._id.lng,
    orders: c.orders,
    value: round(c.value, 2),
    customers: c.customers,
    area: [c.city, c.pincode].filter(Boolean).join(' '),
  }));

  // Every day of the range, oldest first, with zeros where nothing happened.
  const byDay = new Map(daily.map((d) => [d._id, d]));
  const signupsByDay = new Map(signups.map((s) => [s._id, s.n]));
  const series = Array.from({ length: days }, (_, i) => {
    const key = dayKey(new Date(now.getTime() - (days - 1 - i) * DAY));
    const d = byDay.get(key);
    return { day: key, orders: d?.orders ?? 0, value: round(d?.value ?? 0, 2), buyers: d?.buyers ?? 0, newCustomers: signupsByDay.get(key) ?? 0 };
  });

  // Monday-first grid: rows Mon…Sun, columns 0–23 h.
  const hours = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const g of grid) hours[(g._id.d + 5) % 7]![g._id.h] = g.n;

  const t = totals[0];
  const ordersInRange = t?.orders ?? 0;
  const peak = series.reduce((a, b) => (b.orders > a.orders ? b : a), series[0]!);
  const time = timing[0];
  const open = Object.fromEntries(OPEN.map((s) => [s, openNow.find((o) => o._id === s)?.n ?? 0])) as Record<(typeof OPEN)[number], number>;

  return {
    range: { days, from: since, to: now },
    customers: {
      total: customerCounts,
      newInRange: newCustomers,
      ordering: buyers.length,
      repeat: buyers.filter((b) => b.n >= 2).length,
      active: { day: active1, week: active7, month: active30 },
    },
    orders: {
      count: ordersInRange,
      value: round(t?.value ?? 0, 2),
      average: ordersInRange ? round((t?.value ?? 0) / ordersInRange, 2) : 0,
      perDay: round(ordersInRange / days, 2),
      peakDay: peak && peak.orders ? { day: peak.day, orders: peak.orders } : null,
    },
    areas: areaRows.map((a) => ({
      pincode: a._id,
      city: a.city,
      orders: a.orders,
      share: ordersInRange ? round(a.orders / ordersInRange, 3) : 0,
      customers: a.customers,
      value: round(a.value, 2),
      lat: round(a.lat, 5),
      lng: round(a.lng, 5),
    })),
    cells,
    warehouses: { coverKm: COVER_KM, supplyKm: SUPPLY_KM, options: await warehouseOptions(cells, days) },
    series,
    workload: {
      open,
      openTotal: Object.values(open).reduce((a, b) => a + b, 0),
      hours,
      acceptHours: time?.acceptH == null ? null : round(time.acceptH),
      deliverHours: time?.deliverH == null ? null : round(time.deliverH),
      busyFarms: busyFarms.map((f) => ({ farm: f._id, open: f.open, waiting: f.waiting })),
    },
  };
}
