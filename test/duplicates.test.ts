/**
 * One person, one account: duplicate emails and mobile numbers on every path, simultaneous
 * sign-ups, duplicate farm names and listings, warnings for possible duplicate farmers, and a
 * customer who starts selling with the same account.
 */
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app, auth, createAdmin, createCustomer, createFarm, http, placeOrder, productId, addListing, RAIPUR, registerUser, submitApplication, uniquePhone, useDatabase, PRODUCE_PHOTO, registerWithCode, signupCode } from './helpers';
import { User } from '../src/models/User';
import { Farmer } from '../src/models/Farmer';
import { Order } from '../src/models/Order';
import { testOutbox } from '../src/services/email.service';

useDatabase();

const register = (b: Record<string, unknown>) => registerWithCode({ name: 'Ramesh Sahu', password: 'pass1234', role: 'farmer', ...b });
const farmBody = (name: string, at = RAIPUR) => ({ name, city: 'Raipur', address: { line1: 'Near panchayat', village: 'Testgaon', state: 'Chhattisgarh', pincode: '492001' }, location: at, deliveryRadiusKm: 10 });

describe('one email and one mobile number per account', () => {
  it('refuses a second account with the same email or mobile, in any written form', async () => {
    const phone = uniquePhone();
    await register({ email: 'ramesh@test.khetse', phone }).expect(201);
    for (const email of ['ramesh@test.khetse', '  RAMESH@Test.Khetse ']) {
      const r = await register({ email, phone: uniquePhone() });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('EMAIL_TAKEN');
    }
    for (const p of [`+91 ${phone.slice(0, 5)} ${phone.slice(5)}`, `0${phone}`, `91${phone}`]) {
      const r = await register({ email: `other-${Math.random().toString(36).slice(2)}@test.khetse`, phone: p });
      expect(r.body.error.code).toBe('PHONE_TAKEN');
    }
    // Admin-created accounts and sign-up by code follow the same rule.
    const admin = await createAdmin();
    expect((await http().post('/api/admin/users').set(auth(admin.token)).send({ name: 'Ramesh Two', email: 'Ramesh@TEST.khetse', phone: uniquePhone(), role: 'farmer' })).body.error.code).toBe('EMAIL_TAKEN');
    expect((await http().post('/api/admin/users').set(auth(admin.token)).send({ name: 'Ramesh Two', email: 'r2@test.khetse', phone, role: 'farmer' })).body.error.code).toBe('PHONE_TAKEN');
    await http().post('/api/auth/otp/request').send({ email: 'newbie@test.khetse' }).expect(200);
    const code = [...testOutbox].reverse().find((e) => e.to === 'newbie@test.khetse')!.text.slice(0, 6);
    const v = await http().post('/api/auth/otp/verify').send({ email: 'newbie@test.khetse', code }).expect(200);
    expect((await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Newbie', role: 'farmer', phone })).body.error.code).toBe('PHONE_TAKEN');
    // The sign-up can be finished with a free number.
    await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Newbie', role: 'farmer', phone: uniquePhone() }).expect(201);
  });

  it('gives a clear answer when two sign-ups with the same details race', async () => {
    const phone = uniquePhone();
    // One emailed code creates one account: the other attempt is refused, whichever check it hits.
    const code = await signupCode('race@test.khetse');
    const results = await Promise.all([register({ email: 'race@test.khetse', phone: uniquePhone(), code }), register({ email: 'race@test.khetse', phone: uniquePhone(), code })]);
    expect(results.map((r) => r.status).filter((s) => s === 201)).toHaveLength(1);
    expect(['EMAIL_TAKEN', 'OTP_EXPIRED']).toContain(results.find((r) => r.status !== 201)!.body.error.code);
    expect(await User.countDocuments({ email: 'race@test.khetse' })).toBe(1);
    const byPhone = await Promise.all([register({ email: 'race-a@test.khetse', phone }), register({ email: 'race-b@test.khetse', phone })]);
    expect(byPhone.find((r) => r.status === 409)!.body.error.code).toBe('PHONE_TAKEN');
    expect(await User.countDocuments({ phone })).toBe(1);
  });

  it('refuses taking someone else’s email or mobile in the profile', async () => {
    const a = await registerUser('farmer');
    const b = await registerUser('customer');
    expect((await http().patch('/api/users/me').set(auth(a.token)).send({ email: b.email.toUpperCase() })).status).toBe(409);
    expect((await http().patch('/api/users/me').set(auth(a.token)).send({ phone: `+91${b.phone}` })).status).toBe(409);
  });
});

describe('farms and listings', () => {
  it('refuses two farms with the same name for one farmer, but not across farmers', async () => {
    const a = await registerUser('farmer');
    const b = await registerUser('farmer');
    const first = await http().post('/api/farms').set(auth(a.token)).send(farmBody('Green Acres')).expect(201);
    const again = await http().post('/api/farms').set(auth(a.token)).send(farmBody('  green ACRES ', { lng: RAIPUR.lng + 0.05, lat: RAIPUR.lat }));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('FARM_NAME_TAKEN');
    await http().post('/api/farms').set(auth(b.token)).send(farmBody('Green Acres', { lng: RAIPUR.lng + 0.1, lat: RAIPUR.lat })).expect(201);
    // Renaming a second farm to the first one's name is refused too; keeping its own name is fine.
    const second = await http().post('/api/farms').set(auth(a.token)).send(farmBody('River Field', { lng: RAIPUR.lng + 0.05, lat: RAIPUR.lat })).expect(201);
    expect((await http().put(`/api/farms/${second.body.data.farm.id}`).set(auth(a.token)).send({ name: 'Green Acres' })).body.error.code).toBe('FARM_NAME_TAKEN');
    await http().put(`/api/farms/${first.body.data.farm.id}`).set(auth(a.token)).send({ name: 'Green Acres' }).expect(200);
  });

  it('refuses listing the same product twice from one farm', async () => {
    const f = await createFarm();
    await addListing(f.token, 'onion');
    const again = await http().post('/api/inventory').set(auth(f.token)).send({ images: [PRODUCE_PHOTO], product: await productId('onion'), price: 40, unit: 'kg', quantityAvailable: 5, harvestDate: new Date().toISOString().slice(0, 10) });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain('already list');
  });
});

describe('possible duplicate farmers', () => {
  it('warns the reviewer about another farmer’s farm nearby and matching ID digits', async () => {
    const admin = await createAdmin();
    const first = await createFarm({ approved: false });
    await submitApplication(first.token);
    const second = await createFarm({ lng: RAIPUR.lng + 0.0003, approved: false }); // ~30 m away
    await submitApplication(second.token);
    const queue = (await http().get('/api/admin/verification?kind=profile&limit=50').set(auth(admin.token))).body.data as { id: string; warnings: string[] }[];
    const entry = queue.find((x) => x.id === second.farmerId)!;
    expect(entry.warnings.some((w) => /m from .* of another farmer/.test(w))).toBe(true);
    // submitApplication uses the same ID details for every test farmer.
    expect(entry.warnings.some((w) => w.startsWith('Same ID type and last 4 characters'))).toBe(true);
  });
});

describe('a customer starts selling with the same account', () => {
  it('becomes a farmer account, signs in again as a farmer, and starts onboarding', async () => {
    const c = await registerUser('customer');
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ identifier: c.email, password: 'pass1234' }).expect(200);
    const res = await agent.post('/api/users/me/start-selling').expect(200);
    expect(res.body.data.user).toMatchObject({ id: c.user.id, role: 'farmer', email: c.email });
    expect(await Farmer.exists({ user: c.user.id })).toBeTruthy();
    await agent.get('/api/onboarding/me').expect(200);
    // Other devices are signed out (their refresh fails); an old access token can't order any more.
    const f = await createFarm();
    const listing = await addListing(f.token, 'onion');
    const q = (await http().post('/api/orders/quote').send({ items: [{ listing, quantity: 1 }], location: RAIPUR })).body.data;
    const order = await http().post('/api/orders').set({ ...auth(c.token), 'Idempotency-Key': `old-token-${Date.now()}` }).send({ items: [{ listing, quantity: 1 }], addressId: '0'.repeat(24), expectedTotal: q.grandTotal });
    expect(order.status).toBe(403);
    expect((await http().post('/api/users/me/start-selling').set(auth(res.body.data.token))).status).toBe(403);
  });

  it('asks a customer to finish open orders first, and points farmer sign-up to it', async () => {
    const f = await createFarm();
    const listing = await addListing(f.token, 'tomato');
    const c = await createCustomer();
    expect((await placeOrder(c.token, c.addressId, [{ listing, quantity: 1 }])).status).toBe(201);
    const blocked = await http().post('/api/users/me/start-selling').set(auth(c.token));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('OPEN_ORDERS');
    expect(await Order.countDocuments({ customer: c.userId })).toBe(1);

    const user = await User.findById(c.userId).lean();
    const signup = await register({ email: user!.email, phone: uniquePhone() });
    expect(signup.body.error.message).toContain('Start selling');
  });
});

describe('an admin can do anything with one account', () => {
  it('sells as a farmer and shops as a customer, but never from their own farm', async () => {
    const admin = await createAdmin('All Roles Admin');
    const A = auth(admin.token);
    // Farmer side: profile created on first use, farm, application, verified by an admin.
    await http().get('/api/onboarding/me').set(A).expect(200);
    const farm = await http().post('/api/farms').set(A).send(farmBody('Admin Farm', { lng: RAIPUR.lng + 0.2, lat: RAIPUR.lat })).expect(201);
    await submitApplication(admin.token);
    const farmer = await Farmer.findOne({ user: admin.id }).lean();
    await http().post(`/api/admin/farmers/${farmer!._id}/verification`).set(A).send({ profile: 'verified' }).expect(200);
    const own = await addListing(admin.token, 'onion');
    expect(farm.body.data.farm.id).toBeTruthy();

    // Customer side: address and an order from another farm.
    const addr = await http().post('/api/addresses').set(A).send({ name: 'Admin', phone: '9876543210', line1: 'House 1, Test Lane', city: 'Raipur', pincode: '492001', location: RAIPUR }).expect(201);
    const f = await createFarm();
    const theirs = await addListing(f.token, 'tomato');
    expect((await placeOrder(admin.token, addr.body.data.address.id, [{ listing: theirs, quantity: 1 }])).status).toBe(201);
    await http().get('/api/orders/my-orders').set(A).expect(200);

    // Not from their own farm.
    const near = await http().post('/api/addresses').set(A).send({ name: 'Admin', phone: '9876543210', line1: 'Farm gate', city: 'Raipur', pincode: '492001', location: { lng: RAIPUR.lng + 0.2, lat: RAIPUR.lat } }).expect(201);
    const mine = await placeOrder(admin.token, near.body.data.address.id, [{ listing: own, quantity: 1 }], { at: { lng: RAIPUR.lng + 0.2, lat: RAIPUR.lat } });
    expect(mine.body.error.code).toBe('OWN_FARM');

    // Other roles still can't use admin pages.
    expect((await http().get('/api/admin/overview').set(auth(f.token))).status).toBe(403);
  });
});
