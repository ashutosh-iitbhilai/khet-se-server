/**
 * Geotag cross-check: product and farm photos are compared with the farm's location, using the
 * photo's GPS tag (read server-side from Cloudinary) or the phone's location when it was taken.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addListing, auth, createAdmin, createFarm, eastKm, http, productId, RAIPUR, submitApplication, useDatabase } from './helpers';
import { env } from '../src/config/env';
import { Inventory } from '../src/models/Inventory';
import { cloudinaryMetadata, cloudinaryPublicId, parseDms } from '../src/services/photo-geo.service';

useDatabase();

const CLOUD = 'testcloud';
const photo = (name: string) => `https://res.cloudinary.com/${CLOUD}/image/upload/v1700000000/khet-se/products/${name}.jpg`;
/** Fake GPS tags by photo name; any other photo has none. */
const GPS: Record<string, { lat: number; lng: number }> = {};
const dms = (v: number, pos: string, neg: string) => {
  const a = Math.abs(v);
  const d = Math.floor(a);
  const m = Math.floor((a - d) * 60);
  const s = ((a - d) * 60 - m) * 60;
  return `${d} deg ${m}' ${s.toFixed(2)}" ${v >= 0 ? pos : neg}`;
};

let saved: Record<string, string>;
beforeAll(() => {
  saved = { CLOUDINARY_CLOUD_NAME: env.CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY: env.CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET: env.CLOUDINARY_API_SECRET };
  Object.assign(env, { CLOUDINARY_CLOUD_NAME: CLOUD, CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' });
  vi.spyOn(cloudinaryMetadata, 'get').mockImplementation(async (id: string) => {
    const g = GPS[id.split('/').pop()!];
    return g ? { GPSLatitude: dms(g.lat, 'N', 'S'), GPSLongitude: dms(g.lng, 'E', 'W'), GPSLatitudeRef: g.lat >= 0 ? 'North' : 'South', GPSLongitudeRef: 'East', DateTimeOriginal: '2026:12:01 07:30:00' } : {};
  });
});
afterAll(() => {
  Object.assign(env, saved);
  vi.restoreAllMocks();
});

describe('reading a photo location', () => {
  it('parses GPS tags and only trusts our own Cloudinary photos', () => {
    expect(parseDms(`21 deg 12' 30.60" N`)).toBeCloseTo(21.2085, 4);
    expect(parseDms(`81 deg 22' 44.40" W`)).toBeCloseTo(-81.379, 3);
    expect(parseDms('21.25')).toBe(21.25);
    expect(cloudinaryPublicId(photo('abc'))).toBe('khet-se/products/abc');
    expect(cloudinaryPublicId('https://res.cloudinary.com/othercloud/image/upload/v1/x/y.jpg')).toBeNull();
    expect(cloudinaryPublicId('https://images.unsplash.com/photo-1.jpg')).toBeNull();
  });
});

describe('product photos are checked against the farm', () => {
  it('accepts a photo taken at the farm and shows customers it was', async () => {
    const f = await createFarm();
    GPS['at-farm'] = { lat: RAIPUR.lat + 0.002, lng: RAIPUR.lng }; // ~220 m away
    const id = await addListing(f.token, 'onion', { images: [photo('at-farm')] });
    const l = await Inventory.findById(id).lean();
    expect(l!.photoChecks![0]).toMatchObject({ status: 'at_farm', source: 'photo' });
    expect(l!.photoChecks![0].distanceM).toBeLessThan(300);
    const pub = await http().get(`/api/inventory/${id}?lng=${RAIPUR.lng}&lat=${RAIPUR.lat}`).expect(200);
    expect(pub.body.data.item.photoGeo).toEqual({ verified: true, by: 'photo' });
    const list = await http().get(`/api/inventory?lng=${RAIPUR.lng}&lat=${RAIPUR.lat}&q=onion&limit=50`).expect(200);
    expect(list.body.data.find((x: { id: string }) => x.id === id).photoGeo).toEqual({ verified: true, by: 'photo' });
  });

  it('refuses a photo taken away from the farm, on create and on edit', async () => {
    const f = await createFarm();
    GPS['far-away'] = { lat: RAIPUR.lat, lng: eastKm(12) };
    const product = await productId('tomato');
    const res = await http()
      .post('/api/inventory')
      .set(auth(f.token))
      .send({ product, price: 30, unit: 'kg', quantityAvailable: 10, harvestDate: new Date().toISOString().slice(0, 10), images: [photo('far-away')] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('PHOTO_AWAY');
    expect(res.body.error.message).toMatch(/taken 12\.\d km from your farm/);
    const id = await addListing(f.token, 'tomato');
    expect((await http().put(`/api/inventory/${id}`).set(auth(f.token)).send({ images: [photo('far-away')] })).body.error.code).toBe('PHOTO_AWAY');
  });

  it('uses the phone location when the photo has no GPS tag, and marks photos with none as unverified', async () => {
    const f = await createFarm();
    const near = { url: photo('no-tag-1'), lat: RAIPUR.lat, lng: RAIPUR.lng + 0.003, accuracyM: 20 };
    const id = await addListing(f.token, 'carrot', { images: [near.url], photoDevice: [near] });
    expect((await Inventory.findById(id).lean())!.photoChecks![0]).toMatchObject({ status: 'at_farm', source: 'device' });
    expect((await http().get(`/api/inventory/${id}`)).body.data.item.photoGeo).toEqual({ verified: true, by: 'device' });

    const far = { url: photo('no-tag-2'), lat: RAIPUR.lat + 0.2, lng: RAIPUR.lng, accuracyM: 30 };
    const product = await productId('cabbage');
    const refused = await http()
      .post('/api/inventory')
      .set(auth(f.token))
      .send({ product, price: 20, unit: 'piece', quantityAvailable: 5, harvestDate: new Date().toISOString().slice(0, 10), images: [far.url], photoDevice: [far] });
    expect(refused.body.error.code).toBe('PHOTO_AWAY');

    const plain = await addListing(f.token, 'spinach', { images: [photo('no-tag-3')] });
    expect((await Inventory.findById(plain).lean())!.photoChecks![0].status).toBe('no_location');
    expect((await http().get(`/api/inventory/${plain}`)).body.data.item.photoGeo).toBeNull();
  });
});

describe('the upload form check and farm photos', () => {
  it('reports where a photo was taken, for the farm form and for a farm', async () => {
    const f = await createFarm();
    GPS['field-photo'] = { lat: 21.2085, lng: 81.379 };
    const loc = await http().post('/api/uploads/photo-check').set(auth(f.token)).send({ url: photo('field-photo') }).expect(200);
    expect(loc.body.data).toMatchObject({ source: 'photo', status: 'no_location' });
    expect(loc.body.data.lat).toBeCloseTo(21.2085, 4);
    const vsFarm = await http().post('/api/uploads/photo-check').set(auth(f.token)).send({ url: photo('field-photo'), farm: f.farmId }).expect(200);
    expect(vsFarm.body.data.status).toBe('away');
    expect(vsFarm.body.data.distanceM).toBeGreaterThan(20000);
    // Someone else's farm can't be probed.
    const other = await createFarm();
    expect((await http().post('/api/uploads/photo-check').set(auth(other.token)).send({ url: photo('field-photo'), farm: f.farmId })).status).toBe(403);
  });

  it('warns the reviewer when a farm photo was taken away from the pinned location', async () => {
    const admin = await createAdmin();
    const f = await createFarm({ approved: false });
    GPS['farm-elsewhere'] = { lat: RAIPUR.lat + 0.05, lng: RAIPUR.lng }; // ~5.5 km
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ images: [photo('farm-elsewhere')] }).expect(200);
    await submitApplication(f.token);
    const queue = (await http().get('/api/admin/verification?kind=profile&limit=50').set(auth(admin.token))).body.data as { id: string; warnings: string[] }[];
    expect(queue.find((x) => x.id === f.farmerId)!.warnings.some((w) => /was taken 5\.\d km from the pinned farm location/.test(w))).toBe(true);
  });

  it('uses the phone location of a farm photo taken in the app, keeps it on later edits, and shows the admin where it was taken', async () => {
    const admin = await createAdmin('Photo Map Admin');
    const f = await createFarm({ approved: false });
    const shot = { url: photo('farm-camera-1'), lat: RAIPUR.lat + 0.003, lng: RAIPUR.lng, accuracyM: 15 }; // ~330 m, no GPS tag
    const far = { url: photo('farm-camera-2'), lat: RAIPUR.lat, lng: eastKm(3), accuracyM: 20 };
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ images: [shot.url, far.url], photoDevice: [shot, far] }).expect(200);
    const { Farm } = await import('../src/models/Farm');
    const checks = (await Farm.findById(f.farmId).lean())!.photoChecks!;
    expect(checks[0]).toMatchObject({ status: 'at_farm', source: 'device' });
    expect(checks[1]).toMatchObject({ status: 'away', source: 'device' });

    // Editing something else (or moving the pin) doesn't lose where the photos were taken.
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ location: { lng: eastKm(3), lat: RAIPUR.lat } }).expect(200);
    const moved = (await Farm.findById(f.farmId).lean())!.photoChecks!;
    expect(moved.map((c) => [c.source, c.status])).toEqual([['device', 'away'], ['device', 'at_farm']]);

    await submitApplication(f.token);
    const queue = (await http().get('/api/admin/verification?kind=profile&limit=50').set(auth(admin.token))).body.data as { id: string; farms: { location: { lat: number }; photoChecks: { url: string; lat: number; lng: number; source: string; distanceM: number }[] }[]; warnings: string[] }[];
    const item = queue.find((x) => x.id === f.farmerId)!;
    expect(item.farms[0]!.photoChecks).toHaveLength(2);
    expect(item.farms[0]!.photoChecks[0]).toMatchObject({ url: shot.url, source: 'device', lat: shot.lat, lng: shot.lng });
    expect(item.farms[0]!.photoChecks[0]!.distanceM).toBeGreaterThan(2500);
    expect(item.warnings.some((w) => /was taken 3\.\d km from the pinned farm location/.test(w))).toBe(true);
  });
});

