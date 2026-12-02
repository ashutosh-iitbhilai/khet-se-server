/**
 * Fixes from the state-management audit: stale stock writes, stock of expired lots, the on-sale
 * mirror, paused farms, verification decisions, cash-on-delivery amounts and OTP code kinds.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addListing, auth, createAdmin, createCustomer, createFarm, http, placeOrder, registerUser, RAIPUR, useDatabase } from './helpers';
import { env } from '../src/config/env';
import { Inventory } from '../src/models/Inventory';
import { Payment } from '../src/models/Payment';
import { AdminAction } from '../src/models/AdminAction';
import { Farmer } from '../src/models/Farmer';
import { expireBatches } from '../src/modules/listings';
import { testOutbox } from '../src/services/email.service';

useDatabase();

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const visible = async () => (await http().get(`/api/inventory?lng=${RAIPUR.lng}&lat=${RAIPUR.lat}&limit=50`)).body.data.map((l: { id: string }) => l.id);
const stock = async (id: string) => (await Inventory.findById(id).lean())!.quantityAvailable;

let admin: Awaited<ReturnType<typeof createAdmin>>;
beforeAll(async () => {
  admin = await createAdmin('Audit Fixes Admin');
});
afterEach(() => {
  env.QUALITY_REVIEW_CATEGORIES.splice(0);
});

describe('stock is never overwritten from a stale screen', () => {
  it('refuses a "set" when stock changed since the farmer saw it', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'onion', { quantityAvailable: 10 });
    const c = await createCustomer();
    // The farmer's screen shows 10; a customer then reserves 3.
    expect((await placeOrder(c.token, c.addressId, [{ listing: id, quantity: 3 }])).status).toBe(201);
    expect(await stock(id)).toBe(7);

    const stale = await http().patch(`/api/inventory/${id}/stock`).set(auth(f.token)).send({ mode: 'set', quantity: 10, expected: 10 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STOCK_CHANGED');
    expect(await stock(id)).toBe(7);
    await http().patch(`/api/inventory/${id}/stock`).set(auth(f.token)).send({ mode: 'set', quantity: 12, expected: 7 }).expect(200);
    expect(await stock(id)).toBe(12);
  });

  it('refuses a stale stock number from the edit form, but saves other edits', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'onion', { quantityAvailable: 10 });
    await http().patch(`/api/inventory/${id}/stock`).set(auth(f.token)).send({ mode: 'add', quantity: -4 }).expect(200);
    const stale = await http().put(`/api/inventory/${id}`).set(auth(f.token)).send({ quantityAvailable: 20, quantityWas: 10 });
    expect(stale.body.error.code).toBe('STOCK_CHANGED');
    expect(await stock(id)).toBe(6);
    await http().put(`/api/inventory/${id}`).set(auth(f.token)).send({ quantityAvailable: 20, quantityWas: 6, price: 55 }).expect(200);
    expect(await Inventory.findById(id).lean()).toMatchObject({ quantityAvailable: 20, price: 55 });
    await http().put(`/api/inventory/${id}`).set(auth(f.token)).send({ price: 60 }).expect(200);
    expect(await stock(id)).toBe(20);
  });
});

describe('stock of lots that leave sale', () => {
  it('takes an expired lot’s stock off sale; a new harvest brings only its own stock', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'spinach', { harvestDate: day(0), quantityAvailable: 50 }); // 3-day shelf life
    await expireBatches(new Date(Date.now() + 5 * 86_400_000));
    expect(await stock(id)).toBe(0);
    await http().post('/api/batches').set(auth(f.token)).send({ listing: id, harvestDate: day(0), quantity: 20 }).expect(201);
    expect(await stock(id)).toBe(20);
    expect(await visible()).toContain(id);
  });

  it('keeps the stock of lots still in date when an older lot expires', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'spinach', { harvestDate: day(-2), quantityAvailable: 30 });
    await http().post('/api/batches').set(auth(f.token)).send({ listing: id, harvestDate: day(0), quantity: 10 }).expect(201);
    expect(await stock(id)).toBe(40);
    // A day and a half later only the older lot is past its date.
    await expireBatches(new Date(Date.now() + 1.5 * 86_400_000));
    expect(await stock(id)).toBe(10);
    expect(await visible()).toContain(id);
  });

  it('removes a rejected lot’s stock when its re-check fails', async () => {
    env.QUALITY_REVIEW_CATEGORIES.push('leafy-greens');
    const f = await createFarm();
    const id = await addListing(f.token, 'spinach', { harvestDate: day(0), quantityAvailable: 25 });
    const A = auth(admin.token);
    const lotId = (await http().get(`/api/listings/${id}`).set(auth(f.token))).body.data.batches[0].id as string;
    const decide = async (action: string, reason?: string) => {
      const cases = (await http().get('/api/verification/cases?type=batch&limit=50').set(A)).body.data as { id: string; subject: { id: string } }[];
      const c = cases.find((x) => x.subject.id === lotId)!;
      await http().post(`/api/verification/cases/${c.id}/decision`).set(A).send({ action, reason }).expect(200);
    };
    await decide('approve');
    expect(await stock(id)).toBe(25);
    expect(await visible()).toContain(id);
    // A change to the approved lot sends it back for a check; the reviewer rejects it.
    await http().patch(`/api/batches/${lotId}`).set(auth(f.token)).send({ harvestDate: day(-1) }).expect(200);
    await decide('reject', 'Leaves wilted');
    expect(await stock(id)).toBe(0);
    expect(await visible()).not.toContain(id);
  });
});

describe('on-sale flag and paused farms', () => {
  it('writes the on-sale flag with the state', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'tomato');
    await http().post(`/api/listings/${id}/pause`).set(auth(f.token)).expect(200);
    expect(await Inventory.findById(id).lean()).toMatchObject({ isActive: false, workflow: { state: 'PAUSED' } });
    await http().post(`/api/listings/${id}/publish`).set(auth(f.token)).expect(200);
    expect(await Inventory.findById(id).lean()).toMatchObject({ isActive: true, workflow: { state: 'PUBLISHED' } });
  });

  it('does not put a listing on sale when its lot is approved while the farm is paused', async () => {
    env.QUALITY_REVIEW_CATEGORIES.push('fruiting');
    const f = await createFarm();
    const id = await addListing(f.token, 'tomato', { quantityAvailable: 10 });
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ isActive: false }).expect(200);
    const A = auth(admin.token);
    const batch = (await http().get(`/api/listings/${id}`).set(auth(f.token))).body.data.batches[0];
    const cases = (await http().get('/api/verification/cases?type=batch&limit=50').set(A)).body.data as { id: string; subject: { id: string } }[];
    await http().post(`/api/verification/cases/${cases.find((c) => c.subject.id === batch.id)!.id}/decision`).set(A).send({ action: 'approve' }).expect(200);
    expect(await Inventory.findById(id).lean()).toMatchObject({ isActive: false, autoPublish: false, workflow: { state: 'APPROVED' } });
    // The farm reopens: the listing stays off sale until the farmer publishes it.
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ isActive: true }).expect(200);
    expect(await visible()).not.toContain(id);
  });
});

describe('verification decisions', () => {
  it('verifies a new farm of a live farmer without touching the farmer, and refuses to "reject" a live farmer', async () => {
    const f = await createFarm();
    const A = auth(admin.token);
    const second = await http()
      .post('/api/farms')
      .set(auth(f.token))
      .send({ name: 'Second Field', city: 'Raipur', address: { line1: 'Canal road', village: 'Doosragaon', state: 'Chhattisgarh', pincode: '492001' }, location: { lng: RAIPUR.lng + 0.02, lat: RAIPUR.lat }, deliveryRadiusKm: 8 });
    expect(second.status).toBe(201);
    const farmId = second.body.data.farm.id as string;

    const queue = (await http().get('/api/admin/verification?kind=profile').set(A)).body.data as { id: string; onboardingState: string; farms: { id: string; state: string }[] }[];
    const entry = queue.find((x) => x.id === f.farmerId)!;
    expect(entry.onboardingState).toBe('ACTIVE');
    expect(entry.farms.find((x) => x.id === farmId)?.state).toBe('PENDING');

    const url = `/api/admin/farmers/${f.farmerId}/verification`;
    const reject = await http().post(url).set(A).send({ profile: 'rejected', note: 'Wrong farm' });
    expect(reject.status).toBe(409);
    await http().post(url).set(A).send({ farm: { id: farmId, decision: 'verified' } }).expect(200);
    expect((await Farmer.findById(f.farmerId).lean())!.onboardingState).toBe('ACTIVE');
    expect(await AdminAction.exists({ targetId: f.farmerId, action: 'farm.verified' })).toBeTruthy();
    // Nothing left to decide: refused instead of a misleading audit entry.
    expect((await http().post(url).set(A).send({ profile: 'verified' })).body.error.code).toBe('NOTHING_TO_CHANGE');
  });

  it('suspends a live farmer, lists them under rejected and suspended, and reinstates them', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'onion');
    const A = auth(admin.token);
    const url = `/api/admin/farmers/${f.farmerId}/verification`;
    expect((await http().post(url).set(A).send({ profile: 'suspended' })).status).toBe(400); // needs a reason
    await http().post(url).set(A).send({ profile: 'suspended', note: 'Repeated complaints' }).expect(200);
    expect(await visible()).not.toContain(id);
    const closed = (await http().get('/api/admin/verification?kind=closed').set(A)).body.data as { id: string; onboardingState: string }[];
    expect(closed.find((x) => x.id === f.farmerId)?.onboardingState).toBe('SUSPENDED');
    await http().post(url).set(A).send({ profile: 'verified', note: 'Resolved' }).expect(200);
    expect(await visible()).toContain(id);
    expect((await AdminAction.find({ targetId: f.farmerId }).sort({ createdAt: 1 }).lean()).map((a) => a.action)).toEqual(['farmer.profile.suspended', 'farmer.profile.reinstated']);
  });
});

describe('cash on delivery amounts', () => {
  it('collects only the farm parts that were not cancelled', async () => {
    const a = await createFarm();
    const b = await createFarm({ lng: RAIPUR.lng + 0.01 });
    const la = await addListing(a.token, 'onion', { price: 40 });
    const lb = await addListing(b.token, 'tomato', { price: 30 });
    const c = await createCustomer();
    const placed = await placeOrder(c.token, c.addressId, [
      { listing: la, quantity: 2 },
      { listing: lb, quantity: 1 },
    ]);
    expect(placed.status).toBe(201);
    const order = placed.body.data.order;
    const cancelled = order.groups.find((g: { farm: { id: string } | string }) => (typeof g.farm === 'string' ? g.farm : g.farm.id) === b.farmId) ?? order.groups[1];
    await http().post(`/api/admin/orders/${order.id}/groups/${cancelled._id ?? cancelled.id}/cancel`).set(auth(admin.token)).send({ note: 'Farm could not supply' }).expect(200);
    const payment = await Payment.findOne({ order: order.id, provider: 'cod' }).lean();
    expect(payment!.amount).toBeCloseTo(order.grandTotal - cancelled.total, 2);
  });
});

describe('login and reset codes', () => {
  it('a login code does not cancel a pending reset code', async () => {
    const u = await registerUser('customer');
    await http().post('/api/auth/otp/reset/request').send({ email: u.email }).expect(200);
    const resetCode = [...testOutbox].reverse().find((e) => e.to === u.email && e.subject.includes('password reset code'))!.subject.slice(0, 6);
    const { OtpChallenge } = await import('../src/modules/otp-auth');
    await OtpChallenge.collection.updateMany({ email: u.email }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    await http().post('/api/auth/otp/request').send({ email: u.email }).expect(200);
    await http().post('/api/auth/otp/reset').send({ email: u.email, code: resetCode, password: 'newpass987' }).expect(200);
  });
});
