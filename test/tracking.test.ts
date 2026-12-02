/**
 * Live tracking: the customer sees where their delivery is, whether a delivery partner or the
 * farmer brings it, only while it is on its way.
 */
import { describe, expect, it } from 'vitest';
import { Delivery } from '../src/models/Delivery';
import { DeliveryPartner } from '../src/models/DeliveryPartner';
import { addListing, auth, createAdmin, createCustomer, createFarm, http, placeOrder, registerWithCode, uniquePhone, useDatabase } from './helpers';

useDatabase();

const FARM = { lng: 81.63, lat: 30.5 };
const east = (km: number) => ({ lng: FARM.lng + km / 95.8, lat: FARM.lat });

async function setup() {
  const farm = await createFarm({ lng: FARM.lng, lat: FARM.lat, radiusKm: 20 });
  const listing = await addListing(farm.token, 'tomato', { quantityAvailable: 200 });
  async function accepted() {
    const at = east(5);
    const c = await createCustomer(at);
    const placed = await placeOrder(c.token, c.addressId, [{ listing, quantity: 1 }], { at });
    const order = placed.body.data.order;
    const g = order.groups[0];
    await http().put(`/api/orders/${order.id}/status`).set(auth(farm.token)).send({ groupId: g._id, status: 'accepted' }).expect(200);
    return { customer: c, orderId: order.id as string, groupId: g._id as string, code: g.handoverCode as string };
  }
  return { farm, accepted };
}

const track = (token: string, o: { orderId: string; groupId: string }) => http().get(`/api/orders/${o.orderId}/groups/${o.groupId}/tracking`).set(auth(token));

describe('live tracking for the customer', () => {
  it('a farmer delivering themself shares their location while on the way, only to that customer', async () => {
    const { farm, accepted } = await setup();
    const o = await accepted();
    const share = (loc: { lat: number; lng: number }) => http().post(`/api/orders/${o.orderId}/groups/${o.groupId}/location`).set(auth(farm.token)).send({ ...loc, accuracyM: 10 });

    // Not on the way yet: nothing to share or see.
    expect((await share(east(1))).status).toBe(409);
    expect((await track(o.customer.token, o).expect(200)).body.data.available).toBe(false);

    await http().put(`/api/orders/${o.orderId}/status`).set(auth(farm.token)).send({ groupId: o.groupId, status: 'out_for_delivery' }).expect(200);
    // On the way, but the farmer hasn't shared yet.
    expect((await track(o.customer.token, o)).body.data).toMatchObject({ available: true, stage: 'to_you', location: null, courier: { by: 'farmer' } });

    await share(east(3)).expect(200);
    const t = (await track(o.customer.token, o).expect(200)).body.data;
    expect(t).toMatchObject({ available: true, live: true, stage: 'to_you', courier: { by: 'farmer', name: 'Test Farmer' } });
    expect(t.location.lat).toBeCloseTo(FARM.lat, 4);
    expect(t.distanceKm).toBeCloseTo(2, 0);
    expect(t.etaMinutes).toBeGreaterThanOrEqual(5);
    expect(t.etaMinutes).toBeLessThanOrEqual(12);

    // Nobody else can see it.
    const other = await createCustomer();
    expect((await track(other.token, o)).status).toBe(404);
    expect((await track(farm.token, o)).status).toBe(403);
    // Another farmer can't share on this order.
    const otherFarm = await createFarm();
    expect((await http().post(`/api/orders/${o.orderId}/groups/${o.groupId}/location`).set(auth(otherFarm.token)).send(east(2))).status).toBe(409);

    // Delivered: tracking stops and the location is forgotten.
    await http().put(`/api/orders/${o.orderId}/status`).set(auth(farm.token)).send({ groupId: o.groupId, status: 'delivered', code: o.code }).expect(200);
    expect((await track(o.customer.token, o)).body.data.available).toBe(false);
    expect((await Delivery.findOne({ order: o.orderId }))!.tracking).toBeNull();
    expect((await share(east(4))).status).toBe(409);
  });

  it('a delivery partner is tracked from taking the job to the farm, then to the customer', async () => {
    const { farm, accepted } = await setup();
    const admin = await createAdmin('Tracking Admin');
    const reg = await registerWithCode({ name: 'Tara Rider', email: `tara-${Date.now()}@test.khetse`, phone: uniquePhone(), password: 'pass1234', role: 'delivery' });
    const rider = { token: reg.body.data.token as string, userId: reg.body.data.user.id as string };
    await http().patch(`/api/admin/users/${rider.userId}/delivery-partner`).set(auth(admin.token)).send({ approved: true }).expect(200);
    await http().put('/api/delivery/presence').set(auth(rider.token)).send({ online: true, location: { ...east(-1), accuracyM: 8 } }).expect(200);

    const o = await accepted();
    await http().post(`/api/orders/${o.orderId}/groups/${o.groupId}/delivery-partner`).set(auth(farm.token)).expect(200);
    // Requested but nobody has it yet: nothing to track.
    expect((await track(o.customer.token, o)).body.data.available).toBe(false);
    const job = (await Delivery.findOne({ order: o.orderId }))!;
    await http().post(`/api/delivery/jobs/${job._id}/accept`).set(auth(rider.token)).expect(200);

    // On the way to the farm: distance is to the farm.
    const toFarm = (await track(o.customer.token, o)).body.data;
    expect(toFarm).toMatchObject({ available: true, stage: 'to_farm', live: true, courier: { by: 'partner', name: 'Tara Rider', vehicle: 'bike' } });
    expect(toFarm.distanceKm).toBeCloseTo(1, 0);

    await http().post(`/api/delivery/jobs/${job._id}/pickup`).set(auth(rider.token)).expect(200);
    await http().post('/api/delivery/location').set(auth(rider.token)).send({ ...east(4), accuracyM: 6 }).expect(200);
    const toYou = (await track(o.customer.token, o)).body.data;
    expect(toYou).toMatchObject({ stage: 'to_you', live: true });
    expect(toYou.distanceKm).toBeCloseTo(1, 0);

    // The partner's phone stopped sending: shown, but not as live.
    await DeliveryPartner.updateOne({ user: rider.userId }, { $set: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
    expect((await track(o.customer.token, o)).body.data).toMatchObject({ available: true, live: false });

    await http().post(`/api/delivery/jobs/${job._id}/deliver`).set(auth(rider.token)).send({ code: o.code }).expect(200);
    expect((await track(o.customer.token, o)).body.data.available).toBe(false);
  });
});
