/**
 * Integration-test helpers. Everything goes through the real HTTP API except the catalogue
 * seed, so the tests exercise routing, validation, auth and services together.
 */
import request from 'supertest';
import mongoose from 'mongoose';
import { afterAll, beforeAll } from 'vitest';
import { createApp } from '../src/app';
import { connectDatabase } from '../src/config/db';
import { Product } from '../src/models/Product';
import { CATALOGUE } from '../src/scripts/catalogue.data';

export const app = createApp();
export const http = () => request(app);

/** Connects to this file's database, creates indexes (2dsphere!) and seeds the catalogue. */
export function useDatabase() {
  beforeAll(async () => {
    await connectDatabase();
    await Promise.all(Object.values(mongoose.models).map((m) => m.createCollection().then(() => m.syncIndexes())));
    await Product.insertMany(CATALOGUE.map((p) => ({ ...p, isActive: true })));
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  });
}

let seq = 0;
const uniq = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

let phoneSeq = 0;
/** A unique, valid Indian mobile number for this test run. */
export const uniquePhone = () => `9${String(process.pid % 100_000).padStart(5, '0')}${String(phoneSeq++).padStart(4, '0')}`;

/**
 * Asks for the registration code for an address and reads it from the test outbox. Undefined
 * when no code was sent (e.g. the address is taken or invalid).
 */
export async function signupCode(email: unknown): Promise<string | undefined> {
  if (typeof email !== 'string' || !email.includes('@')) return undefined;
  const to = email.trim().toLowerCase();
  const res = await http().post('/api/auth/otp/register/request').send({ email: to });
  if (res.status !== 200) return undefined;
  const { testOutbox } = await import('../src/services/email.service');
  const at = testOutbox.findLastIndex((e) => e.to === to && e.subject === 'Confirm your email for Khet Se');
  if (at < 0) return undefined;
  // Taken out again, so tests that count the emails a flow sends see only their own.
  const [mail] = testOutbox.splice(at, 1);
  return mail!.text.match(/\b\d{6}\b/)?.[0];
}

/** POST /api/auth/register with the emailed code filled in; `.expect(status)` works as with supertest. */
export function registerWithCode(body: Record<string, unknown>) {
  const p = (async () => {
    const code = body.code ?? (await signupCode(body.email));
    return http().post('/api/auth/register').send({ ...body, ...(code ? { code } : {}) });
  })();
  return Object.assign(p, {
    expect: (status: number) =>
      p.then((r) => {
        if (r.status !== status) throw new Error(`expected ${status}, got ${r.status} ${JSON.stringify(r.body)}`);
        return r;
      }),
  });
}

export async function registerUser(role: 'customer' | 'farmer', overrides: Record<string, unknown> = {}) {
  const email = `${role}-${uniq()}@test.khetse`;
  const phone = (overrides.phone as string) || uniquePhone();
  const res = await registerWithCode({ name: role === 'farmer' ? 'Test Farmer' : 'Test Customer', email, password: 'pass1234', role, ...overrides, phone });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.data.token as string, user: res.body.data.user, email, phone };
}

export const RAIPUR = { lng: 81.6296, lat: 21.2514 };

/** Farmer + farm at a point. `km` is a rough offset east of central Raipur. */
/**
 * Puts a farmer and their farms straight into the ACTIVE (verified) state — a test shortcut for
 * the full onboarding + review flow, which has its own tests (onboarding.test.ts).
 */
export async function activateFarmer(farmerId: string) {
  const { OnboardingApplication } = await import('../src/core/onboarding');
  const { syncFarmer } = await import('../src/modules/farmer-onboarding');
  const { Farm } = await import('../src/models/Farm');
  await OnboardingApplication.updateOne({ 'subject.id': farmerId }, { $set: { 'workflow.state': 'ACTIVE' }, $inc: { 'workflow.version': 1 } });
  await Farm.updateMany({ farmer: farmerId }, { $set: { 'workflow.state': 'ACTIVE' }, $inc: { 'workflow.version': 1 } });
  await syncFarmer(farmerId);
}

export async function createFarm(opts: { name?: string; lng?: number; lat?: number; radiusKm?: number; approved?: boolean } = {}) {
  const farmer = await registerUser('farmer');
  const res = await http()
    .post('/api/farms')
    .set(auth(farmer.token))
    .send({
      name: opts.name ?? `Farm ${uniq()}`,
      city: 'Raipur',
      address: { line1: 'Near panchayat', village: 'Testgaon', state: 'Chhattisgarh', pincode: '492001' },
      location: { lng: opts.lng ?? RAIPUR.lng, lat: opts.lat ?? RAIPUR.lat },
      deliveryRadiusKm: opts.radiusKm ?? 10,
    });
  if (res.status !== 201) throw new Error(`farm failed: ${res.status} ${JSON.stringify(res.body)}`);
  const me = await http().get('/api/farmers/me').set(auth(farmer.token));
  const farmerId = me.body.data.farmer.id as string;
  if (opts.approved !== false) await activateFarmer(farmerId);
  return { token: farmer.token, farmId: res.body.data.farm.id as string, farmerId };
}

export async function productId(slug: string) {
  const p = await Product.findOne({ slug });
  if (!p) throw new Error(`no product ${slug}`);
  return String(p._id);
}

const today = () => new Date().toISOString().slice(0, 10);

/** Lists a catalogue product on the farmer's farm. Fresh by default. */
export async function addListing(token: string, slug: string, opts: Record<string, unknown> = {}) {
  const product = await productId(slug);
  const p = await Product.findById(product);
  const dates =
    p!.type === 'fresh'
      ? { harvestDate: today() }
      : { processedDate: today(), expiryDate: new Date(Date.now() + 200 * 86400000).toISOString().slice(0, 10), packSizeGrams: 200 };
  const res = await http()
    .post('/api/inventory')
    .set(auth(token))
    .send({ product, price: 40, unit: p!.defaultUnit, quantityAvailable: 50, images: [PRODUCE_PHOTO], ...dates, ...opts });
  if (res.status !== 201) throw new Error(`listing failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data.item.id as string;
}

export async function createCustomer(at = RAIPUR) {
  const c = await registerUser('customer');
  const res = await http()
    .post('/api/addresses')
    .set(auth(c.token))
    .send({ name: 'Test Customer', phone: '9876543210', line1: 'House 1, Test Lane', city: 'Raipur', pincode: '492001', location: at });
  if (res.status !== 201) throw new Error(`address failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: c.token, userId: c.user.id as string, addressId: res.body.data.address.id as string };
}

export async function quote(items: { listing: string; quantity: number }[], location = RAIPUR) {
  const res = await http().post('/api/orders/quote').send({ items, location });
  return res.body.data;
}

export async function placeOrder(
  token: string,
  addressId: string,
  items: { listing: string; quantity: number }[],
  opts: { paymentMethod?: 'cod' | 'online'; key?: string; expectedTotal?: number; at?: { lng: number; lat: number } } = {},
) {
  const total = opts.expectedTotal ?? (await quote(items, opts.at)).grandTotal;
  return http()
    .post('/api/orders')
    .set({ ...auth(token), 'Idempotency-Key': opts.key ?? `key-${uniq()}-${Math.random().toString(36).slice(2)}` })
    .send({ items, addressId, paymentMethod: opts.paymentMethod ?? 'cod', expectedTotal: total });
}

/** km offset → degrees near 21°N (good enough for placing test farms). */
export const eastKm = (km: number) => RAIPUR.lng + km / 103.9;
export const northKm = (km: number) => RAIPUR.lat + km / 110.6;

/** An admin account, logged in. */
export async function createAdmin(name = 'Ops Admin') {
  const bcrypt = (await import('bcryptjs')).default;
  const { User } = await import('../src/models/User');
  const phone = uniquePhone();
  await User.create({ name, phone, email: `admin-${phone}@test.khetse`, role: 'admin', status: 'active', passwordHash: await bcrypt.hash('admin-pass-123', 10) });
  const res = await http().post('/api/auth/login').send({ identifier: phone, password: 'admin-pass-123' });
  return { token: res.body.data.token as string, id: res.body.data.user.id as string, phone };
}

/** The farmer's own produce photo (new listings need at least one). */
export const PRODUCE_PHOTO = 'https://res.cloudinary.com/demo/image/upload/v1/khet-se/products/tomatoes.jpg';

/** A photo URL on an allowed image host (farms need at least one photo to apply). */
export const FARM_PHOTO = 'https://res.cloudinary.com/demo/image/upload/sample.jpg';

/** Completes and submits a farmer's onboarding application (the farm must already exist). */
export async function submitApplication(token: string, certification: Record<string, unknown> = { claimsOrganic: false }) {
  const { Farm } = await import('../src/models/Farm');
  const me = await http().get('/api/onboarding/me').set(auth(token));
  const appId = me.body.data.application.id as string;
  for (const f of me.body.data.farms as { id: string }[]) await Farm.updateOne({ _id: f.id }, { $set: { images: [FARM_PHOTO] } });
  const steps: [string, Record<string, unknown>][] = [
    ['personal', { bio: 'We grow vegetables without chemicals.', experienceYears: 10, addressLine: 'House 1, Testgaon', district: 'Raipur', pincode: '492001', idType: 'aadhaar', idLast4: '1234', idDocument: 'https://example.org/id.jpg' }],
    ['farm', {}],
    ['certification', certification],
  ];
  for (const [step, body] of steps) {
    const r = await http().patch(`/api/onboarding/${appId}/steps/${step}`).set(auth(token)).send(body);
    if (r.status !== 200) throw new Error(`step ${step} failed: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const r = await http().post(`/api/onboarding/${appId}/submit`).set(auth(token)).send({});
  if (r.status !== 200) throw new Error(`submit failed: ${r.status} ${JSON.stringify(r.body)}`);
  return appId;
}
