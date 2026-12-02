/**
 * Listings & harvest batches: multiple batches per listing, independent quality decisions,
 * the publication gate, revalidation after changes, expiry, organic rule, drafts, traceability
 * and the migration of existing listings.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addListing, auth, createAdmin, createCustomer, createFarm, http, placeOrder, productId, PRODUCE_PHOTO, RAIPUR, useDatabase } from './helpers';
import { env } from '../src/config/env';
import { Inventory } from '../src/models/Inventory';
import { Order } from '../src/models/Order';
import { expireBatches, ProductBatch } from '../src/modules/listings';
import { migrateListings } from '../src/modules/listings/migrate';
import { WorkflowEvent } from '../src/core/workflow';

useDatabase();

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const visible = async () => (await http().get(`/api/inventory?lng=${RAIPUR.lng}&lat=${RAIPUR.lat}&limit=50`)).body.data.map((l: { id: string }) => l.id);
const details = async (token: string, id: string) => (await http().get(`/api/listings/${id}`).set(auth(token))).body.data;
const addBatch = (token: string, listing: string, body: Record<string, unknown>) => http().post('/api/batches').set(auth(token)).send({ listing, ...body });

let admin: Awaited<ReturnType<typeof createAdmin>>;
beforeAll(async () => {
  admin = await createAdmin();
});
afterEach(() => {
  env.QUALITY_REVIEW_CATEGORIES.splice(0); // back to self-declared quality
});

describe('listings and batches (self-declared quality)', () => {
  it('records each harvest as its own batch and sells the freshest approved one', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'onion', { harvestDate: day(-10), quantityAvailable: 20 });
    expect(await visible()).toContain(id);
    let d = await details(f.token, id);
    expect(d.state).toBe('PUBLISHED');
    expect(d.batches).toHaveLength(1);
    expect(d.batches[0]).toMatchObject({ state: 'APPROVED', onSale: true, qualityMode: 'self' });
    expect(d.batches[0].code).toMatch(/^KSB-\d{6}-[2-9A-Z]{5}$/);

    // A second harvest of the same product: its own batch, added to stock, and now the one on sale.
    const second = await addBatch(f.token, id, { harvestDate: day(-1), quantity: 15, storage: 'Shade, raised racks' });
    expect(second.status).toBe(201);
    d = await details(f.token, id);
    expect(d.batches).toHaveLength(2);
    expect(d.batches.find((b: { onSale: boolean }) => b.onSale).id).toBe(second.body.data.id);
    const listing = (await Inventory.findById(id).lean())!;
    expect(listing.quantityAvailable).toBe(35);
    expect(new Date(listing.harvestDate!).toISOString().slice(0, 10)).toBe(day(-1));
    // Independent histories.
    expect(await WorkflowEvent.countDocuments({ entityType: 'batch', entityId: second.body.data.id })).toBe(2); // submitted, approved
  });

  it('validates batch dates and refuses organic claims without a verified certificate', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'tomato');
    expect((await addBatch(f.token, id, { harvestDate: day(2), quantity: 5 })).body.error.details[0]).toMatchObject({ field: 'harvestDate', message: 'Harvest date cannot be in the future' });
    const organic = await addBatch(f.token, id, { harvestDate: day(0), quantity: 5, organicClaim: true });
    expect(organic.status).toBe(400);
    expect(organic.body.error.details[0].field).toBe('organicClaim');
    expect((await http().post('/api/inventory').set(auth(f.token)).send({ images: [PRODUCE_PHOTO], product: await productId('carrot'), price: 30, unit: 'kg', quantityAvailable: 5, harvestDate: day(0), organicClaim: true })).status).toBe(400);
    expect(await Inventory.exists({ farm: f.farmId, productName: 'Carrot' })).toBeNull(); // nothing half-created
  });

  it('re-checks an approved batch when critical details change, keeping the history', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'potato', { harvestDate: day(-3) });
    const batchId = (await details(f.token, id)).batches[0].id;
    await http().patch(`/api/batches/${batchId}`).set(auth(f.token)).send({ storage: 'Cold store' }).expect(200); // not critical
    expect((await WorkflowEvent.find({ entityId: batchId }).lean()).map((e) => e.to)).toEqual(['SUBMITTED', 'APPROVED']);
    await http().patch(`/api/batches/${batchId}`).set(auth(f.token)).send({ harvestDate: day(-2) }).expect(200);
    const events = await WorkflowEvent.find({ entityId: batchId }).sort({ version: 1 }).lean();
    expect(events.map((e) => e.to)).toEqual(['SUBMITTED', 'APPROVED', 'REINSPECTION_REQUIRED', 'SUBMITTED', 'APPROVED']);
    expect(events[2].reason).toBe('Changed after approval: harvestDate');
    expect(await visible()).toContain(id);
  });

  it('expires batches past their date; a new harvest brings the listing back', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'spinach', { harvestDate: day(0) }); // 3-day shelf life
    expect(await expireBatches(new Date(Date.now() + 5 * 86_400_000))).toBeGreaterThanOrEqual(1);
    expect((await details(f.token, id)).state).toBe('EXPIRED');
    expect(await visible()).not.toContain(id);
    await addBatch(f.token, id, { harvestDate: day(0), quantity: 10 }).expect(201);
    expect((await details(f.token, id)).state).toBe('PUBLISHED');
    expect(await visible()).toContain(id);
  });

  it('saves drafts that are never shown, and asks for a harvest before validation passes', async () => {
    const f = await createFarm();
    const draft = await http().post('/api/listings').set(auth(f.token)).send({ product: await productId('carrot'), price: 35, unit: 'kg', images: [PRODUCE_PHOTO] });
    expect(draft.status).toBe(201);
    expect(draft.body.data.state).toBe('DRAFT');
    const id = draft.body.data.id as string;
    expect(await visible()).not.toContain(id);
    expect((await http().post(`/api/listings/${id}/publish`).set(auth(f.token))).status).toBe(409); // nothing approved to sell
    const submitted = await http().post(`/api/listings/${id}/submit`).set(auth(f.token)).expect(200);
    expect(submitted.body.data).toMatchObject({ state: 'ACTION_REQUIRED', reason: 'Please fix: add a harvest batch' });
    await addBatch(f.token, id, { harvestDate: day(0), quantity: 12 }).expect(201);
    const live = await details(f.token, id);
    expect(live.state).toBe('PUBLISHED');
    expect(live.history.map((h: { to: string }) => h.to)).toEqual(['DRAFT', 'SUBMITTED', 'VALIDATING', 'ACTION_REQUIRED', 'SUBMITTED', 'VALIDATING', 'QUALITY_REVIEW', 'APPROVED', 'PUBLISHED']);
    expect((await Inventory.findById(id).lean())!.quantityAvailable).toBe(12);
  });

  it('asks for the farmer’s own photo before a product goes on sale', async () => {
    const f = await createFarm();
    const product = await productId('cabbage');
    const noPhoto = await http().post('/api/inventory').set(auth(f.token)).send({ product, price: 25, unit: 'piece', quantityAvailable: 10, harvestDate: day(0) });
    expect(noPhoto.status).toBe(400);
    expect(noPhoto.body.error.details[0]).toMatchObject({ field: 'images', message: 'Required' });
    const empty = await http().post('/api/inventory').set(auth(f.token)).send({ product, price: 25, unit: 'piece', quantityAvailable: 10, harvestDate: day(0), images: [] });
    expect(empty.body.error.details[0].message).toBe('Add at least one photo of your produce');
    const stock = await http().post('/api/inventory').set(auth(f.token)).send({ product, price: 25, unit: 'piece', quantityAvailable: 10, harvestDate: day(0), images: ['/images/products/cabbage.jpg'] });
    expect(stock.body.error.details[0].message).toBe('Use your own photo of the produce, not the catalogue picture');
    // A draft may be saved without photos, but can't pass validation.
    const draft = await http().post('/api/listings').set(auth(f.token)).send({ product, price: 25, unit: 'piece' });
    const submitted = await http().post(`/api/listings/${draft.body.data.id}/submit`).set(auth(f.token)).expect(200);
    expect(submitted.body.data.reason).toContain('add a photo of your produce');
    // An existing listing can't drop its last photo.
    const id = await addListing(f.token, 'onion');
    expect((await http().put(`/api/inventory/${id}`).set(auth(f.token)).send({ images: [] })).status).toBe(400);
  });

  it('pauses and publishes through the workflow, including the old on/off switch and farm pause', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'tomato');
    await http().put(`/api/inventory/${id}`).set(auth(f.token)).send({ isActive: false }).expect(200);
    expect((await details(f.token, id)).state).toBe('PAUSED');
    expect(await visible()).not.toContain(id);
    await http().post(`/api/listings/${id}/publish`).set(auth(f.token)).expect(200);
    expect(await visible()).toContain(id);
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ isActive: false }).expect(200);
    expect((await details(f.token, id)).state).toBe('PAUSED');
  });

  it('records the batch on each order line (traceability)', async () => {
    const f = await createFarm();
    const id = await addListing(f.token, 'onion', { quantityAvailable: 30 });
    const batch = (await details(f.token, id)).batches[0];
    const c = await createCustomer();
    const placed = await placeOrder(c.token, c.addressId, [{ listing: id, quantity: 2 }]);
    expect(placed.status).toBe(201);
    const order = (await Order.findById(placed.body.data.order.id).lean())!;
    expect(order.groups[0].items[0]).toMatchObject({ batchCode: batch.code });
    expect(String(order.groups[0].items[0].batch)).toBe(batch.id);
  });
});

describe('admin-reviewed quality (configured categories)', () => {
  it('blocks publication until a reviewer approves the batch, and decides each batch independently', async () => {
    env.QUALITY_REVIEW_CATEGORIES.push('fruiting'); // tomatoes need a reviewer
    const f = await createFarm();
    const id = await addListing(f.token, 'tomato', { quantityAvailable: 10 });
    let d = await details(f.token, id);
    expect(d.state).toBe('QUALITY_REVIEW');
    expect(d.batches[0]).toMatchObject({ state: 'SUBMITTED', qualityMode: 'review' });
    expect(await visible()).not.toContain(id);
    expect((await http().post(`/api/listings/${id}/publish`).set(auth(f.token))).status).toBe(409);

    const A = auth(admin.token);
    const queue = (await http().get('/api/verification/cases?type=batch&limit=50').set(A)).body.data as { id: string; subject: { id: string } }[];
    const first = queue.find((c) => c.subject.id === d.batches[0].id)!;
    await http().post(`/api/verification/cases/${first.id}/decision`).set(A).send({ action: 'approve' }).expect(200);
    expect(await visible()).toContain(id);

    // A second harvest is rejected; the listing keeps selling the approved one.
    const second = (await addBatch(f.token, id, { harvestDate: day(0), quantity: 8 })).body.data;
    const secondCase = ((await http().get('/api/verification/cases?type=batch&limit=50').set(A)).body.data as { id: string; subject: { id: string } }[]).find((c) => c.subject.id === second.id)!;
    expect((await http().post(`/api/verification/cases/${secondCase.id}/decision`).set(A).send({ action: 'reject' })).status).toBe(400); // reason required
    await http().post(`/api/verification/cases/${secondCase.id}/decision`).set(A).send({ action: 'reject', reason: 'Bruised fruit in photos' }).expect(200);
    d = await details(f.token, id);
    expect(d.state).toBe('PUBLISHED');
    expect(d.batches.find((b: { id: string }) => b.id === second.id)).toMatchObject({ state: 'REJECTED', reason: 'Bruised fruit in photos' });
    expect((await Inventory.findById(id).lean())!.quantityAvailable).toBe(10); // a rejected lot never reaches stock
  });

  it('hides a listing whose only batch is changed after approval until it is approved again', async () => {
    env.QUALITY_REVIEW_CATEGORIES.push('all');
    const f = await createFarm();
    const id = await addListing(f.token, 'potato', { harvestDate: day(-4) });
    const A = auth(admin.token);
    const caseOf = async (batchId: string) => ((await http().get('/api/verification/cases?type=batch&limit=50').set(A)).body.data as { id: string; subject: { id: string } }[]).find((c) => c.subject.id === batchId)!;
    const batchId = (await details(f.token, id)).batches[0].id;
    await http().post(`/api/verification/cases/${(await caseOf(batchId)).id}/decision`).set(A).send({ action: 'approve' }).expect(200);
    expect(await visible()).toContain(id);

    await http().patch(`/api/batches/${batchId}`).set(auth(f.token)).send({ quantity: 500 }).expect(200); // from 50 to 500: a different lot
    const d = await details(f.token, id);
    expect(d.state).toBe('QUALITY_REVIEW');
    expect(d.batches[0].state).toBe('SUBMITTED');
    expect(await visible()).not.toContain(id);
    await http().post(`/api/verification/cases/${(await caseOf(batchId)).id}/decision`).set(A).send({ action: 'approve' }).expect(200);
    expect(await visible()).toContain(id);
  });
});

describe('migration of existing listings', () => {
  it('turns each listing’s harvest into its first batch and keeps what customers see', async () => {
    const f = await createFarm();
    const live = await addListing(f.token, 'onion');
    const base = (await Inventory.findById(live).lean())!;
    const insert = (o: Record<string, unknown>) =>
      Inventory.collection.insertOne({ ...base, _id: undefined, workflow: undefined, activeBatch: undefined, activeBatchCode: undefined, ...o } as never).then((r) => String(r.insertedId));
    const onion = await productId('onion');
    const legacyLive = await insert({ product: await productId('garlic').catch(() => onion), productName: 'Legacy', isActive: true, organicClaim: true, harvestDate: new Date() });
    const legacyStale = await insert({ product: await productId('spinach'), productName: 'Stale', isActive: true, harvestDate: new Date(Date.now() - 10 * 86_400_000) });
    const legacyPaused = await insert({ product: await productId('carrot'), productName: 'Paused', isActive: false, harvestDate: new Date() });

    const counts = await migrateListings();
    expect(counts.listings).toBe(3);
    const get = async (id: string) => (await Inventory.findById(id).lean())!;
    expect((await get(legacyLive)).workflow.state).toBe('PUBLISHED');
    expect((await get(legacyLive)).organicClaim).toBe(false); // no verified certificate
    expect((await get(legacyStale)).workflow.state).toBe('EXPIRED');
    expect((await get(legacyPaused)).workflow.state).toBe('PAUSED');
    expect(await ProductBatch.countDocuments({ listing: { $in: [legacyLive, legacyStale, legacyPaused] } })).toBe(3);
    expect((await migrateListings()).listings).toBe(0); // idempotent
  });
});
