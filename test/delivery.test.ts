/**
 * Khet Se deliveries, done by admins: a farmer hands an order's delivery to Khet Se, any admin
 * takes it, picks it up and hands it over with the customer's code. Former delivery accounts are
 * migrated to customer accounts.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Delivery } from '../src/models/Delivery';
import { DeliveryPartner } from '../src/models/DeliveryPartner';
import { Order } from '../src/models/Order';
import { Session } from '../src/models/Session';
import { User } from '../src/models/User';
import { Notification } from '../src/modules/notifications';
import { migrateDeliveryAccounts } from '../src/scripts/migrate-delivery-accounts';
import { addListing, auth, createAdmin, createCustomer, createFarm, eastKm, http, northKm, placeOrder, RAIPUR, registerUser, useDatabase } from './helpers';

useDatabase();

describe('Khet Se deliveries (admins deliver)', () => {
  let farm: Awaited<ReturnType<typeof createFarm>>;
  let listing: string;
  let admin: Awaited<ReturnType<typeof createAdmin>>;
  let colleague: Awaited<ReturnType<typeof createAdmin>>;

  beforeAll(async () => {
    farm = await createFarm({ name: 'Delivery Test Farm', lng: eastKm(2), lat: RAIPUR.lat, radiusKm: 15 });
    listing = await addListing(farm.token, 'tomato', { quantityAvailable: 500 });
    admin = await createAdmin('Asha Admin');
    colleague = await createAdmin('Vikram Admin');
  });

  /** A COD order accepted by the farmer: the starting point for every delivery. */
  async function acceptedOrder() {
    const at = { lng: eastKm(-3), lat: northKm(1) };
    const c = await createCustomer(at);
    const placed = await placeOrder(c.token, c.addressId, [{ listing, quantity: 2 }], { at });
    if (placed.status !== 201) throw new Error(`order failed: ${placed.status} ${JSON.stringify(placed.body)}`);
    const order = placed.body.data.order;
    const group = order.groups[0];
    await http().put(`/api/orders/${order.id}/status`).set(auth(farm.token)).send({ groupId: group._id, status: 'accepted' }).expect(200);
    return { customer: c, orderId: order.id as string, groupId: group._id as string, code: group.handoverCode as string, total: group.total as number };
  }
  const request = (o: { orderId: string; groupId: string }) => http().post(`/api/orders/${o.orderId}/groups/${o.groupId}/delivery-partner`).set(auth(farm.token));
  const board = (token: string) => http().get('/api/delivery/jobs/available').set(auth(token));
  const jobOf = async (orderId: string) => (await Delivery.findOne({ order: orderId }))!;

  it('has no delivery account type: sign-up refuses it and only admins reach delivery pages', async () => {
    const res = await http().post('/api/auth/register').send({ name: 'Rider', phone: '9811100001', password: 'pass1234', role: 'delivery' });
    expect(res.status).toBe(400);
    const c = await registerUser('customer');
    expect((await board(c.token)).status).toBe(403);
    expect((await board(farm.token)).status).toBe(403);
    // An admin gets a courier profile on first use; no setup is needed to see open deliveries.
    const profile = await http().get('/api/delivery/profile').set(auth(admin.token)).expect(200);
    expect(profile.body.data.profile).toMatchObject({ vehicle: 'bike', base: null });
  });

  it('runs a delivery end to end: request → admins notified → take → pickup → code → delivered, cash counted', async () => {
    const o = await acceptedOrder();
    const req = await request(o);
    expect(req.status).toBe(200);
    expect(req.body.data.order.groups[0].deliveryMode).toBe('partner');

    // Every admin hears about it.
    for (const a of [admin, colleague]) {
      await expect.poll(() => Notification.countDocuments({ user: a.id, type: 'delivery_requested' })).toBeGreaterThan(0);
    }

    const job = (await board(admin.token)).body.data.find((j: { codAmount: number }) => j.codAmount === o.total);
    expect(job).toMatchObject({ courierName: null, mine: false });
    // Admins see contacts on the open list, to call the farmer before going.
    expect(job.pickup.farmerPhone).toBeTruthy();

    const accepted = await http().post(`/api/delivery/jobs/${job.id}/accept`).set(auth(admin.token)).expect(200);
    expect(accepted.body.data.job).toMatchObject({ status: 'assigned', courierName: 'Asha Admin', mine: true });
    // Colleagues see who has it.
    const active = await http().get('/api/delivery/jobs?view=active').set(auth(colleague.token));
    expect(active.body.data.find((j: { id: string }) => j.id === job.id)).toMatchObject({ courierName: 'Asha Admin', mine: false });

    // The customer sees who is coming; the farmer can't deliver it themself any more.
    const forCustomer = await http().get(`/api/orders/${o.orderId}`).set(auth(o.customer.token));
    expect(forCustomer.body.data.order.groups[0].courier).toMatchObject({ name: 'Asha Admin' });
    expect((await http().put(`/api/orders/${o.orderId}/status`).set(auth(farm.token)).send({ groupId: o.groupId, status: 'out_for_delivery' })).status).toBe(409);

    // Must pick up before delivering; a wrong code is refused.
    expect((await http().post(`/api/delivery/jobs/${job.id}/deliver`).set(auth(admin.token)).send({ code: o.code })).status).toBe(409);
    await http().post(`/api/delivery/jobs/${job.id}/pickup`).set(auth(admin.token)).expect(200);
    const wrong = o.code === '0000' ? '1111' : '0000';
    expect((await http().post(`/api/delivery/jobs/${job.id}/deliver`).set(auth(admin.token)).send({ code: wrong })).status).toBe(400);
    const done = await http().post(`/api/delivery/jobs/${job.id}/deliver`).set(auth(admin.token)).send({ code: o.code }).expect(200);
    expect(done.body.data.job.status).toBe('delivered');

    const order = await Order.findById(o.orderId);
    expect(order!.groups[0]!).toMatchObject({ status: 'delivered', paymentCollected: true });
    expect(order!.groups[0]!.history.map((h) => h.by)).toEqual(['customer', 'farmer', 'delivery', 'delivery']);

    const mine = (await http().get('/api/delivery/overview').set(auth(admin.token))).body.data;
    expect(mine.today).toMatchObject({ jobs: 1, cash: o.total, myCash: o.total });
    const theirs = (await http().get('/api/delivery/overview').set(auth(colleague.token))).body.data;
    expect(theirs.today).toMatchObject({ jobs: 1, cash: o.total, myCash: 0 });
    const history = await http().get('/api/delivery/jobs?view=completed&mine=true').set(auth(admin.token));
    expect(history.body.data.map((j: { id: string }) => j.id)).toContain(job.id);
    // Finished jobs keep names and areas, not phone numbers.
    expect(history.body.data[0].drop.phone).toBeUndefined();
  });

  it('only one admin gets a delivery when several take it at once, but any admin can finish it', async () => {
    const o = await acceptedOrder();
    await request(o).expect(200);
    const job = await jobOf(o.orderId);
    const admins = [admin, colleague, await createAdmin('Third Admin')];
    const results = await Promise.all(admins.map((a) => http().post(`/api/delivery/jobs/${job._id}/accept`).set(auth(a.token))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const other = admins[results.findIndex((r) => r.status === 409)]!;
    // Team work: a colleague at the farm can pick it up and hand it over.
    await http().post(`/api/delivery/jobs/${job._id}/pickup`).set(auth(other.token)).expect(200);
    await http().post(`/api/delivery/jobs/${job._id}/deliver`).set(auth(other.token)).send({ code: o.code }).expect(200);
  });

  it('lists open deliveries nearest first when a base is set, and by due date without one', async () => {
    const near = await acceptedOrder();
    await request(near).expect(200);
    await http().put('/api/delivery/profile').set(auth(colleague.token)).send({ base: { lng: eastKm(2), lat: RAIPUR.lat, label: 'Farm side' } }).expect(200);
    const withBase = (await board(colleague.token)).body.data;
    expect(withBase.length).toBeGreaterThan(0);
    expect(withBase[0].pickupDistanceKm).toBeLessThan(1);
    await http().put('/api/delivery/profile').set(auth(colleague.token)).send({ base: null }).expect(200);
    const without = (await board(colleague.token)).body.data;
    expect(without.length).toBe(withBase.length);
    expect(without[0].pickupDistanceKm).toBeUndefined();
  });

  it('a taken delivery can be put back before pickup, not after', async () => {
    const [a, b] = await Promise.all([acceptedOrder(), acceptedOrder()]);
    await request(a).expect(200);
    await request(b).expect(200);
    const ja = await jobOf(a.orderId);
    const jb = await jobOf(b.orderId);
    await http().post(`/api/delivery/jobs/${ja._id}/accept`).set(auth(admin.token)).expect(200);
    await http().post(`/api/delivery/jobs/${jb._id}/accept`).set(auth(admin.token)).expect(200);

    await http().post(`/api/delivery/jobs/${ja._id}/release`).set(auth(colleague.token)).expect(200);
    expect(await Delivery.findById(ja._id)).toMatchObject({ status: 'requested', partner: null });
    expect((await Order.findById(a.orderId))!.groups[0]!.courier).toBeUndefined();

    await http().post(`/api/delivery/jobs/${jb._id}/pickup`).set(auth(admin.token)).expect(200);
    expect((await http().post(`/api/delivery/jobs/${jb._id}/release`).set(auth(admin.token))).status).toBe(409);
  });

  it('the farmer can withdraw an untaken request, or cancel the order and remove the delivery', async () => {
    const o = await acceptedOrder();
    await request(o).expect(200);
    expect((await request(o)).status).toBe(409); // already requested
    const withdrawn = await http().delete(`/api/orders/${o.orderId}/groups/${o.groupId}/delivery-partner`).set(auth(farm.token)).expect(200);
    expect(withdrawn.body.data.order.groups[0].deliveryMode).toBe('self');
    expect(await jobOf(o.orderId)).toMatchObject({ status: 'scheduled', mode: 'self' });
    await http().put(`/api/orders/${o.orderId}/status`).set(auth(farm.token)).send({ groupId: o.groupId, status: 'out_for_delivery' }).expect(200);

    const o2 = await acceptedOrder();
    await request(o2).expect(200);
    const job = await jobOf(o2.orderId);
    await http().post(`/api/delivery/jobs/${job._id}/accept`).set(auth(admin.token)).expect(200);
    const late = await http().delete(`/api/orders/${o2.orderId}/groups/${o2.groupId}/delivery-partner`).set(auth(farm.token));
    expect(late.status).toBe(409);
    expect(late.body.error.message).toMatch(/Khet Se has already taken/);
    await http().put(`/api/orders/${o2.orderId}/status`).set(auth(farm.token)).send({ groupId: o2.groupId, status: 'cancelled', note: 'Crop failed' }).expect(200);
    expect((await Delivery.findById(job._id))!.status).toBe('cancelled');
    expect((await http().post(`/api/delivery/jobs/${job._id}/pickup`).set(auth(admin.token))).status).toBe(409);
  });

  it('a request is only possible after the farmer accepts the order', async () => {
    const c = await createCustomer();
    const placed = await placeOrder(c.token, c.addressId, [{ listing, quantity: 1 }]);
    const group = placed.body.data.order.groups[0];
    expect((await request({ orderId: placed.body.data.order.id, groupId: group._id })).status).toBe(409);
  });

  it('migrates old delivery accounts to customers, signs them out and frees their untaken deliveries', async () => {
    const o = await acceptedOrder();
    await request(o).expect(200);
    const job = await jobOf(o.orderId);
    // An old-style rider who had taken this delivery.
    const rider = await registerUser('customer');
    await User.collection.updateOne({ _id: new (await import('mongoose')).Types.ObjectId(rider.user.id) }, { $set: { role: 'delivery' } });
    const profile = await DeliveryPartner.create({ user: rider.user.id });
    await Delivery.updateOne({ _id: job._id }, { $set: { status: 'assigned', partner: profile._id } });
    await Order.updateOne({ _id: o.orderId, 'groups._id': o.groupId }, { $set: { 'groups.$.courier': { partner: profile._id, name: 'Old Rider' } } });

    const r = await migrateDeliveryAccounts();
    expect(r).toEqual({ converted: 1, released: 1 });
    expect((await User.findById(rider.user.id))!.role).toBe('customer');
    expect(await Session.countDocuments({ user: rider.user.id, revokedAt: null })).toBe(0);
    expect(await Delivery.findById(job._id)).toMatchObject({ status: 'requested', partner: null });
    expect((await Order.findById(o.orderId))!.groups[0]!.courier).toBeUndefined();
    // Running it again changes nothing.
    expect(await migrateDeliveryAccounts()).toEqual({ converted: 0, released: 0 });
  });
});
