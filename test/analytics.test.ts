/**
 * Admin analytics: demand by area and map square, suggested warehouse spots, app usage and
 * order workload.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { addListing, auth, createAdmin, createCustomer, createFarm, eastKm, http, placeOrder, RAIPUR, useDatabase } from './helpers';
import { clusterDemand } from '../src/services/analytics.service';
import { Order } from '../src/models/Order';

useDatabase();

const EAST = { lng: eastKm(25), lat: RAIPUR.lat };
let admin: Awaited<ReturnType<typeof createAdmin>>;

beforeAll(async () => {
  admin = await createAdmin('Analytics Admin');
  // Two clusters 25 km apart, each with its own farm: 3 orders in Raipur, 1 to the east.
  const west = await createFarm({ radiusKm: 15 });
  const east = await createFarm({ lng: EAST.lng, lat: EAST.lat, radiusKm: 15 });
  const tomato = await addListing(west.token, 'tomato', { quantityAvailable: 50 });
  const onion = await addListing(east.token, 'onion', { quantityAvailable: 50 });

  const a = await createCustomer(RAIPUR);
  const B = { lng: RAIPUR.lng + 0.003, lat: RAIPUR.lat };
  const b = await createCustomer(B);
  const c = await createCustomer(EAST);
  for (const [cust, listing, at] of [
    [a, tomato, RAIPUR],
    [a, tomato, RAIPUR],
    [b, tomato, B],
    [c, onion, EAST],
  ] as const) {
    const r = await placeOrder(cust.token, cust.addressId, [{ listing, quantity: 1 }], { at });
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  }
  // A farmer accepts one order, so there is an acceptance time.
  const o = await Order.findOne({ 'groups.farmName': { $exists: true }, 'address.location.coordinates.0': EAST.lng });
  await http().put(`/api/orders/${o!._id}/status`).set(auth(east.token)).send({ groupId: o!.groups[0]!._id, status: 'accepted' }).expect(200);
});

describe('admin analytics', () => {
  it('is for admins only, with a fixed set of ranges', async () => {
    const c = await createCustomer();
    expect((await http().get('/api/admin/analytics').set(auth(c.token))).status).toBe(403);
    expect((await http().get('/api/admin/analytics?days=12').set(auth(admin.token))).status).toBe(400);
  });

  it('shows where orders go, and where warehouses would serve them best', async () => {
    const res = await http().get('/api/admin/analytics?days=30').set(auth(admin.token)).expect(200);
    const d = res.body.data;
    expect(d.orders).toMatchObject({ count: 4 });
    expect(d.customers).toMatchObject({ ordering: 3, repeat: 1 });
    expect(d.customers.total).toBeGreaterThanOrEqual(4);
    expect(d.customers.newInRange).toBeGreaterThanOrEqual(4);
    // Everyone just registered, so their sessions count as active today.
    expect(d.customers.active.day.customers).toBeGreaterThanOrEqual(3);

    // Busiest map square first: the Raipur one with 3 orders from 2 customers.
    expect(d.cells[0]).toMatchObject({ orders: 3, customers: 2, area: 'Raipur 492001' });
    expect(d.cells).toHaveLength(2);
    expect(d.areas[0]).toMatchObject({ pincode: '492001', orders: 4, customers: 3 });

    // One warehouse sits between the clusters, pulled towards Raipur; two sit on each cluster.
    const [one, two] = d.warehouses.options;
    expect(one.count).toBe(1);
    expect(one.spots[0].lng).toBeGreaterThan(RAIPUR.lng);
    expect(one.spots[0].lng).toBeLessThan(RAIPUR.lng + (EAST.lng - RAIPUR.lng) / 2);
    expect(two.spots.map((s: { orders: number }) => s.orders)).toEqual([3, 1]);
    expect(two.spots[0]).toMatchObject({ share: 0.75, withinCoverKm: 1 });
    expect(two.spots[0].avgKm).toBeLessThan(1);
    expect(two.spots[1].farmsNearby).toBeGreaterThanOrEqual(1);
    expect(two.withinCoverKm).toBe(1);
    expect(one.withinCoverKm).toBeLessThan(1);

    // Daily series covers the whole range; the grid holds every order once.
    expect(d.series).toHaveLength(30);
    expect(d.series.reduce((s: number, x: { orders: number }) => s + x.orders, 0)).toBe(4);
    expect(d.workload.hours.flat().reduce((a: number, b: number) => a + b, 0)).toBe(4);
    expect(d.workload.open).toMatchObject({ pending: 3, accepted: 1 });
    expect(d.workload.acceptHours).toBeGreaterThanOrEqual(0);
    expect(d.workload.busyFarms[0]).toMatchObject({ open: 3, waiting: 3 });
  });

  it('leaves cancelled orders out of demand', async () => {
    const before = (await http().get('/api/admin/analytics?days=7').set(auth(admin.token))).body.data.orders.count;
    const o = await Order.findOne({ status: 'placed' });
    await Order.updateOne({ _id: o!._id }, { $set: { status: 'cancelled' } });
    expect((await http().get('/api/admin/analytics?days=7').set(auth(admin.token))).body.data.orders.count).toBe(before - 1);
  });
});

describe('warehouse clustering', () => {
  it('finds one centre per cluster, weighted by orders', () => {
    const cell = (lat: number, lng: number, orders: number) => ({ lat, lng, orders, value: 0, customers: 1, area: '' });
    const groups = clusterDemand([cell(21.2, 81.3, 10), cell(21.21, 81.3, 30), cell(21.2, 81.7, 5)], 2);
    expect(groups).toHaveLength(2);
    const west = groups.find((g) => g.center.lng < 81.5)!;
    expect(west.center.lat).toBeCloseTo(21.2075, 4); // pulled towards the busier square
    expect(clusterDemand([], 3)).toEqual([]);
    expect(clusterDemand([cell(21, 81, 1)], 3)).toHaveLength(1);
  });
});
