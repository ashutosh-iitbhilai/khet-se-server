/**
 * Delivery partners and dispatch: partners sign up, get approved, go online with their live
 * location; a job a farmer hands to Khet Se is offered to the best-placed partners in widening
 * waves; the first to accept gets it and everyone else sees it was taken.
 */
import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { Delivery } from '../src/models/Delivery';
import { DeliveryPartner } from '../src/models/DeliveryPartner';
import { Order } from '../src/models/Order';
import { AdminAction } from '../src/models/AdminAction';
import { DISPATCH, dispatch, dispatchDue, payoutFor, rankPartners } from '../src/services/dispatch.service';
import { addListing, auth, createAdmin, createCustomer, createFarm, http, placeOrder, registerWithCode, uniquePhone, useDatabase } from './helpers';

useDatabase();

/** Each test works in its own area (~110 km apart) so partners from one test don't reach another. */
let areaSeq = 0;
function area() {
  const base = { lng: 81.63, lat: 15 + areaSeq++ * 1.0 };
  /** A point `km` east of the farm. */
  const east = (km: number) => ({ lng: base.lng + km / 103.9, lat: base.lat });
  return { base, east };
}

let admin: Awaited<ReturnType<typeof createAdmin>>;
async function getAdmin() {
  admin ??= await createAdmin('Dispatch Admin');
  return admin;
}

let seq = 0;
/** A delivery partner: signed up, approved by an admin (unless said not), online at `at`. */
async function partner(name: string, at: { lng: number; lat: number } | null, opts: { approved?: boolean } = {}) {
  const email = `rider${seq++}-${Date.now().toString(36)}@test.khetse`;
  const res = await registerWithCode({ name, email, phone: uniquePhone(), password: 'pass1234', role: 'delivery' });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  const token = res.body.data.token as string;
  const userId = res.body.data.user.id as string;
  if (opts.approved !== false) await http().patch(`/api/admin/users/${userId}/delivery-partner`).set(auth((await getAdmin()).token)).send({ approved: true }).expect(200);
  if (at) await http().put('/api/delivery/presence').set(auth(token)).send({ online: true, location: { ...at, accuracyM: 10 } }).expect(200);
  const profile = (await DeliveryPartner.findOne({ user: userId }))!;
  return { name, token, userId, id: profile._id };
}

/** A farm in its area with stock, and a way to make accepted COD orders that ask Khet Se to deliver. */
async function farmIn(a: ReturnType<typeof area>) {
  const f = await createFarm({ lng: a.base.lng, lat: a.base.lat, radiusKm: 20 });
  const listing = await addListing(f.token, 'tomato', { quantityAvailable: 500 });
  async function requested() {
    const at = a.east(3);
    const c = await createCustomer(at);
    const placed = await placeOrder(c.token, c.addressId, [{ listing, quantity: 1 }], { at });
    if (placed.status !== 201) throw new Error(JSON.stringify(placed.body));
    const order = placed.body.data.order;
    const g = order.groups[0];
    await http().put(`/api/orders/${order.id}/status`).set(auth(f.token)).send({ groupId: g._id, status: 'accepted' }).expect(200);
    await http().post(`/api/orders/${order.id}/groups/${g._id}/delivery-partner`).set(auth(f.token)).expect(200);
    const job = (await Delivery.findOne({ order: order.id }))!;
    return { orderId: order.id as string, groupId: g._id as string, code: g.handoverCode as string, total: g.total as number, jobId: String(job._id), customer: c };
  }
  return { farm: f, requested };
}

const offered = async (jobId: string) => ((await Delivery.findById(jobId))!.offers ?? []).map((o) => String(o.partner));
const offersOf = async (p: { token: string }) => (await http().get('/api/delivery/offers').set(auth(p.token)).expect(200)).body.data as { open: { id: string; payout: number; pickupDistanceKm: number }[]; gone: { id: string; outcome: string }[] };

describe('dispatching a delivery to partners', () => {
  it('offers the closest approved, online partners first, then wider circles', async () => {
    const a = area();
    const { requested } = await farmIn(a);
    const [p05, p15, p3, p4, p8, p15km, p25] = await Promise.all([
      partner('Half km', a.east(0.5)),
      partner('One and a half', a.east(1.5)),
      partner('Three', a.east(3)),
      partner('Four', a.east(4)),
      partner('Eight', a.east(8)),
      partner('Fifteen', a.east(15)),
      partner('Twenty five', a.east(25)),
    ]);
    // Close by, but not eligible: offline, not approved, location too old.
    const offline = await partner('Offline', null);
    await DeliveryPartner.updateOne({ _id: offline.id }, { $set: { lastLocation: { type: 'Point', coordinates: [a.east(0.2).lng, a.east(0.2).lat] } } });
    const unapproved = await partner('Unapproved', a.east(0.3), { approved: false });
    const stale = await partner('Stale', a.east(0.4));
    await DeliveryPartner.updateOne({ _id: stale.id }, { $set: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } });

    const job = await requested();
    // Wave 1 (5 km, 3 partners): the three closest.
    expect((await offered(job.jobId)).sort()).toEqual([p05, p15, p3].map((p) => String(p.id)).sort());
    const mine = await offersOf(p05);
    expect(mine.open.map((o) => o.id)).toContain(job.jobId);
    expect(mine.open[0]).toMatchObject({ payout: payoutFor((await Delivery.findById(job.jobId))!.distanceKm) });
    expect(mine.open[0]!.pickupDistanceKm).toBeCloseTo(0.5, 0);
    expect((await offersOf(p4)).open).toHaveLength(0);

    // Not due yet: nothing more goes out.
    expect(await dispatch(job.jobId)).toEqual([]);
    // Wave 2 (10 km, up to 5 more) once the wave time has passed.
    const later = new Date(Date.now() + (DISPATCH.waveSeconds + 1) * 1000);
    expect((await dispatch(job.jobId, { now: later })).map(String).sort()).toEqual([p4, p8].map((p) => String(p.id)).sort());
    // Wave 3 (20 km): the rest within range; 25 km is too far.
    const later2 = new Date(later.getTime() + (DISPATCH.waveSeconds + 1) * 1000);
    expect((await dispatchDue(later2)).offered).toBeGreaterThanOrEqual(1);
    const all = await offered(job.jobId);
    expect(all).toContain(String(p15km.id));
    expect(all).not.toContain(String(p25.id));
    for (const p of [offline, unapproved, stale]) expect(all).not.toContain(String(p.id));
  });

  it('a partner already carrying deliveries ranks behind a free one a little further away; a full one is skipped', async () => {
    const a = area();
    const near = await partner('Busy but near', a.east(0.5));
    const free = await partner('Free', a.east(2));
    const full = await partner('Full', a.east(0.2));
    const fake = (p: Types.ObjectId, n: number) =>
      Delivery.collection.insertMany(
        Array.from({ length: n }, () => ({ order: new Types.ObjectId(), group: new Types.ObjectId(), farmer: new Types.ObjectId(), farm: new Types.ObjectId(), customer: new Types.ObjectId(), distanceKm: 1, status: 'assigned', scheduledFor: new Date(), mode: 'partner', partner: p, offers: [], wave: 0 })),
      );
    await fake(near.id, 2); // 0.5 km + 2 × 1.5 km = 3.5 > 2 km
    await fake(full.id, 3); // maxActiveJobs is 3
    const ranked = await rankPartners({ type: 'Point', coordinates: [a.base.lng, a.base.lat] }, 5);
    expect(ranked.map((r) => String(r.partner))).toEqual([String(free.id), String(near.id)]);
    expect(ranked[1]).toMatchObject({ activeJobs: 2 });
  });

  it('the first partner to accept gets it; the others see it was taken and cannot take it', async () => {
    const a = area();
    const { requested } = await farmIn(a);
    const riders = await Promise.all([partner('Asha', a.east(0.5)), partner('Bina', a.east(1)), partner('Chetan', a.east(1.5))]);
    const job = await requested();
    const results = await Promise.all(riders.map((r) => http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(r.token))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const winner = riders[results.findIndex((r) => r.status === 200)]!;
    for (const [i, r] of results.entries()) if (r.status === 409) expect(r.body.error.code).toBe('TAKEN');

    // The losers' offers turn into "taken"; the winner has it in their active deliveries.
    for (const r of riders.filter((x) => x !== winner)) {
      const o = await offersOf(r);
      expect(o.open.map((x) => x.id)).not.toContain(job.jobId);
      expect(o.gone.find((x) => x.id === job.jobId)).toMatchObject({ outcome: 'taken' });
    }
    const active = await http().get('/api/delivery/jobs?view=active').set(auth(winner.token)).expect(200);
    expect(active.body.data.map((j: { id: string }) => j.id)).toEqual([job.jobId]);
    // Partners never see other partners' deliveries.
    const loser = riders.find((x) => x !== winner)!;
    expect((await http().get('/api/delivery/jobs?view=active').set(auth(loser.token))).body.data).toHaveLength(0);
    expect((await http().post(`/api/delivery/jobs/${job.jobId}/pickup`).set(auth(loser.token))).status).toBe(404);
    // The customer sees who is coming.
    expect((await Order.findById(job.orderId))!.groups[0]!.courier).toMatchObject({ name: winner.name });
  });

  it('when everyone offered skips, the next wave goes out at once', async () => {
    const a = area();
    const { requested } = await farmIn(a);
    const first = await Promise.all([partner('W1a', a.east(0.5)), partner('W1b', a.east(1)), partner('W1c', a.east(2))]);
    const second = await partner('W2', a.east(7));
    const job = await requested();
    expect(await offered(job.jobId)).not.toContain(String(second.id));
    for (const p of first.slice(0, 2)) await http().post(`/api/delivery/jobs/${job.jobId}/skip`).set(auth(p.token)).expect(200);
    expect(await offered(job.jobId)).not.toContain(String(second.id)); // one hasn't answered yet
    await http().post(`/api/delivery/jobs/${job.jobId}/skip`).set(auth(first[2]!.token)).expect(200);
    expect(await offered(job.jobId)).toContain(String(second.id));
    // A skipped offer is gone from the skipper's list and can't be accepted any more.
    expect((await offersOf(first[0]!)).open).toHaveLength(0);
    expect((await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(first[0]!.token))).body.error.code).toBe('NOT_OFFERED');
    await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(second.token)).expect(200);
  });

  it('a job given back is offered to partners who have not seen it; a withdrawn request shows as withdrawn', async () => {
    const a = area();
    const { farm, requested } = await farmIn(a);
    const [x, y] = await Promise.all([partner('Xavier', a.east(0.5)), partner('Yamini', a.east(1))]);
    const job = await requested();
    await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(x.token)).expect(200);
    const z = await partner('Zoya', a.east(1.2)); // came online after the first wave
    await http().post(`/api/delivery/jobs/${job.jobId}/release`).set(auth(x.token)).expect(200);
    const d = (await Delivery.findById(job.jobId))!;
    expect(d).toMatchObject({ status: 'requested', partner: null });
    expect(d.offers.find((o) => String(o.partner) === String(x.id))!.response).toBe('released');
    expect(await offered(job.jobId)).toContain(String(z.id));
    expect((await offersOf(x)).open).toHaveLength(0); // not offered again to the one who gave it back
    expect((await offersOf(y)).open.map((o) => o.id)).toContain(job.jobId);

    await http().delete(`/api/orders/${job.orderId}/groups/${job.groupId}/delivery-partner`).set(auth(farm.token)).expect(200);
    expect((await offersOf(y)).gone.find((o) => o.id === job.jobId)).toMatchObject({ outcome: 'withdrawn' });
    expect((await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(y.token))).body.error.code).toBe('WITHDRAWN');
  });

  it('only approved partners with room can take jobs; admins can take any open job', async () => {
    const a = area();
    const { requested } = await farmIn(a);
    const pending = await partner('Pending', a.east(0.5), { approved: false });
    const job = await requested();
    expect((await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(pending.token))).status).toBe(403);
    // Going online is allowed (to test the app), but no offers come until approval.
    expect((await offersOf(pending)).open).toHaveLength(0);
    const adm = await getAdmin();
    await http().patch(`/api/admin/users/${pending.userId}/delivery-partner`).set(auth(adm.token)).send({ approved: true, note: 'Licence checked' }).expect(200);
    expect(await AdminAction.countDocuments({ action: 'delivery.partner.approved', targetId: new Types.ObjectId(pending.userId) })).toBe(1);
    const detail = (await http().get(`/api/admin/users/${pending.userId}`).set(auth(adm.token))).body.data.user;
    expect(detail.partner).toMatchObject({ approved: true, online: true, activeJobs: 0 });
    // The admin takes the job even though it was never offered to them.
    await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(adm.token)).expect(200);
  });

  it('a partner coming online near a job that went through every wave is offered it straight away', async () => {
    const a = area();
    const { requested } = await farmIn(a);
    const job = await requested(); // nobody around: every wave finds no one
    expect((await Delivery.findById(job.jobId))!.wave).toBe(DISPATCH.waves.length);
    const late = await partner('Latecomer', a.east(2));
    expect((await offersOf(late)).open.map((o) => o.id)).toEqual([job.jobId]);
  });

  it('a partner delivers end to end and sees what they earned and the cash to hand in', async () => {
    const a = area();
    const { requested } = await farmIn(a);
    const p = await partner('Deepa', a.east(1));
    // Going online needs a location; the app then keeps sending it.
    expect((await http().put('/api/delivery/presence').set(auth(p.token)).send({ online: true })).status).toBe(400);
    await http().post('/api/delivery/location').set(auth(p.token)).send({ lat: a.east(0.8).lat, lng: a.east(0.8).lng, accuracyM: 8 }).expect(200);
    const job = await requested();
    await http().post(`/api/delivery/jobs/${job.jobId}/accept`).set(auth(p.token)).expect(200);
    await http().post(`/api/delivery/jobs/${job.jobId}/pickup`).set(auth(p.token)).expect(200);
    const done = await http().post(`/api/delivery/jobs/${job.jobId}/deliver`).set(auth(p.token)).send({ code: job.code }).expect(200);
    expect(done.body.data.job.status).toBe('delivered');
    const ov = (await http().get('/api/delivery/overview').set(auth(p.token)).expect(200)).body.data;
    const d = (await Delivery.findById(job.jobId))!;
    expect(ov.myToday).toMatchObject({ jobs: 1, earned: d.payout, cash: job.total });
    expect(ov.openJobs).toBeUndefined(); // team numbers are for admins
    // Going offline stops offers.
    await http().put('/api/delivery/presence').set(auth(p.token)).send({ online: false }).expect(200);
    expect((await http().post('/api/delivery/location').set(auth(p.token)).send({ lat: 1, lng: 1 })).status).toBe(409);
  });
});
