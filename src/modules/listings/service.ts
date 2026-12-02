/**
 * Listings & harvest batches (Khet Se domain module).
 *
 *   Product (catalogue)  →  Listing (the farmer's offer: price, unit, stock)  →  Batches (harvests)
 *
 * A listing is sold only while it is PUBLISHED and has an APPROVED, unexpired batch; the
 * listing's harvest / expiry dates are copied from the freshest such batch, so the existing
 * freshness score and sellable rule keep working unchanged. Listing stock stays the single
 * number checkout reserves against (stock safety is untouched).
 *
 * `reconcileListing` is the one place that moves a listing in response to its batches.
 */
import crypto from 'crypto';
import type { ClientSession, Types } from 'mongoose';
import { Inventory } from '../../models/Inventory';
import { Product } from '../../models/Product';
import { Farm } from '../../models/Farm';
import { Farmer } from '../../models/Farmer';
import { ApiError } from '../../utils/ApiError';
import { withTransaction } from '../../utils/transaction';
import { invalidateRecommendations } from '../../config/cache';
import { logger } from '../../utils/logger';
import { recordAudit, type Actor } from '../../core/audit';
import { availableActions, history, transition, WorkflowEvent } from '../../core/workflow';
import * as verification from '../../core/verification';
import { checkPhotos, formatDistance, type DeviceFix } from '../../services/photo-geo.service';
import { fromPoint } from '../../core/geo';
import { ProductBatch, type IProductBatch } from './batch.model';
import { REVALIDATION, batchQualityWorkflow, listingWorkflow, qualityModeFor, type BatchState, type ListingState } from './definitions';

const SYSTEM: Actor = { role: 'system' };
const DAY = 86_400_000;
const MAX_HARVEST_AGE_DAYS = 60;

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

// ─── Rules ───────────────────────────────────────────────────────────────────

export interface BatchDates {
  harvestDate?: Date | null;
  processedDate?: Date | null;
  expiryDate?: Date | null;
}

/** Date rules for fresh and dry produce (used for batches and for the legacy listing form). */
export function batchDateErrors(type: 'fresh' | 'dry', v: BatchDates) {
  const endOfToday = new Date(startOfToday().getTime() + DAY - 1);
  const errors: { field: string; message: string }[] = [];
  if (type === 'fresh') {
    if (!v.harvestDate) errors.push({ field: 'harvestDate', message: 'Harvest date is required for fresh produce' });
    else if (v.harvestDate > endOfToday) errors.push({ field: 'harvestDate', message: 'Harvest date cannot be in the future' });
    else if (v.harvestDate.getTime() < startOfToday().getTime() - MAX_HARVEST_AGE_DAYS * DAY)
      errors.push({ field: 'harvestDate', message: `Harvest date must be within the last ${MAX_HARVEST_AGE_DAYS} days` });
  } else {
    if (!v.processedDate) errors.push({ field: 'processedDate', message: 'Processing date is required for dry products' });
    else if (v.processedDate > endOfToday) errors.push({ field: 'processedDate', message: 'Processing date cannot be in the future' });
    if (!v.expiryDate) errors.push({ field: 'expiryDate', message: 'Expiry date is required for dry products' });
    else if (v.expiryDate <= startOfToday()) errors.push({ field: 'expiryDate', message: 'Expiry date must be in the future' });
    else if (v.processedDate && v.expiryDate <= v.processedDate) errors.push({ field: 'expiryDate', message: 'Expiry date must be after the processing date' });
  }
  return errors;
}

/** When a batch stops being sellable: dry → its expiry date; fresh → harvest + shelf life. */
export function batchSellableUntil(b: Pick<IProductBatch, 'productType' | 'harvestDate' | 'expiryDate'>, shelfLifeDays: number): Date | null {
  if (b.productType === 'dry') return b.expiryDate ?? null;
  return b.harvestDate ? new Date(new Date(b.harvestDate).getTime() + shelfLifeDays * DAY) : null;
}

/** An organic claim needs the farmer's verified certificate. */
export async function assertOrganicAllowed(farmerId: Types.ObjectId, claim: boolean | undefined) {
  if (!claim) return;
  const f = await Farmer.findById(farmerId, 'organicCertification.status').lean();
  if (f?.organicCertification?.status !== 'verified') {
    throw ApiError.badRequest('Only farmers with a verified organic certificate can sell produce as organic', [
      { field: 'organicClaim', message: 'Add your organic certificate first; it must be verified' },
    ]);
  }
}

function newBatchCode() {
  const d = new Date();
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  return `KSB-${ymd}-${Array.from(crypto.randomBytes(5), (b) => alphabet[b % alphabet.length]).join('')}`;
}

// ─── Reconciler ──────────────────────────────────────────────────────────────

const shelfLifeOf = async (productId: Types.ObjectId, session?: ClientSession) =>
  (await Product.findById(productId, 'shelfLifeDays').session(session ?? null).lean())?.shelfLifeDays ?? 0;

async function listingTransition(id: Types.ObjectId, action: string, actor: Actor, opts: { reason?: string; set?: Record<string, unknown>; session?: ClientSession } = {}) {
  const res = await transition({
    def: listingWorkflow,
    model: Inventory,
    entityType: 'listing',
    id,
    action,
    actor,
    reason: opts.reason,
    session: opts.session,
    set: opts.set,
    // The on-sale mirror is written in the same atomic update as the state, so they never disagree.
    setFor: (to) => ({ isActive: to === 'PUBLISHED' }),
  });
  return res;
}

/**
 * Brings a listing in line with its batches:
 *   - copies the freshest approved, unexpired batch's dates and organic claim onto the listing;
 *   - waiting for quality → approved → published (if the farmer wants it on sale);
 *   - nothing sellable left → back to quality review, needs attention, or expired.
 */
export async function reconcileListing(listingId: Types.ObjectId | string, session?: ClientSession) {
  const listing = await Inventory.findById(listingId).session(session ?? null);
  if (!listing) return;
  let state = (listing.workflow?.state ?? 'DRAFT') as ListingState;
  if (['DRAFT', 'ARCHIVED', 'SUBMITTED', 'VALIDATING'].includes(state)) return;

  const now = new Date();
  const shelf = await shelfLifeOf(listing.product, session);
  const batches = await ProductBatch.find({ listing: listing._id }).sort({ createdAt: -1 }).session(session ?? null).lean();
  const sellable = batches
    .filter((b) => b.workflow.state === 'APPROVED' && (batchSellableUntil(b, shelf)?.getTime() ?? 0) > now.getTime())
    .sort((a, b) => new Date(b.harvestDate ?? b.processedDate ?? 0).getTime() - new Date(a.harvestDate ?? a.processedDate ?? 0).getTime());
  const best = sellable[0];

  // A lot that expired or was rejected after its stock was counted must stop being sold. Sales
  // aren't tied to lots, so assume the oldest produce sold first: stock can't exceed what the
  // lots still on sale brought in. Done once per lot, so later manual stock changes stand.
  const counted = (b: (typeof batches)[number]) => b.stockAdded || !b.addToStock;
  const gone = batches.filter((b) => ['EXPIRED', 'REJECTED'].includes(b.workflow.state) && counted(b) && !b.stockRemoved);
  if (gone.length) {
    const cap = sellable.filter(counted).reduce((sum, b) => sum + b.quantity, 0);
    await ProductBatch.updateMany({ _id: { $in: gone.map((b) => b._id) } }, { $set: { stockRemoved: true } }, { session });
    await Inventory.updateOne({ _id: listing._id }, { $min: { quantityAvailable: cap } }, { session });
  }

  const pending = batches.some((b) => ['NOT_INSPECTED', 'SUBMITTED', 'UNDER_REVIEW', 'REINSPECTION_REQUIRED'].includes(b.workflow.state));

  if (best) {
    const set = {
      harvestDate: best.harvestDate ?? null,
      processedDate: best.processedDate ?? null,
      expiryDate: best.expiryDate ?? null,
      organicClaim: best.organicClaim,
      activeBatch: best._id,
      activeBatchCode: best.code,
    };
    await Inventory.updateOne({ _id: listing._id }, { $set: set }, { session });
    if (state === 'QUALITY_REVIEW' || state === 'EXPIRED') {
      await listingTransition(listing._id, 'approve', SYSTEM, { session });
      state = 'APPROVED';
    }
    if (state === 'APPROVED' && listing.autoPublish) {
      // A paused farm keeps its listings off sale until the farmer publishes them again.
      const farm = await Farm.findById(listing.farm, 'isActive').session(session ?? null).lean();
      if (farm?.isActive) await listingTransition(listing._id, 'publish', SYSTEM, { session });
      else await Inventory.updateOne({ _id: listing._id }, { $set: { autoPublish: false } }, { session });
    }
    return;
  }

  // Nothing approved and in date.
  await Inventory.updateOne({ _id: listing._id }, { $unset: { activeBatch: 1, activeBatchCode: 1 } }, { session });
  if (['PUBLISHED', 'APPROVED', 'PAUSED'].includes(state)) {
    if (pending) await listingTransition(listing._id, 'requalify', SYSTEM, { session });
    else await listingTransition(listing._id, 'expire', SYSTEM, { reason: 'No harvest batch in date', session });
    return;
  }
  if (state === 'QUALITY_REVIEW' && !pending) {
    const rejected = batches.find((b) => b.workflow.state === 'REJECTED');
    if (rejected) await listingTransition(listing._id, 'request_info', SYSTEM, { reason: `Batch ${rejected.code} failed its quality check: ${rejected.workflow.reason ?? 'see the reviewer’s note'}`, session });
    else if (batches.length && batches.every((b) => b.workflow.state === 'EXPIRED')) await listingTransition(listing._id, 'expire', SYSTEM, { reason: 'Every batch is past its date', session });
  }
}

// ─── Batches ─────────────────────────────────────────────────────────────────

/** Runs the quality policy right after a batch is submitted. */
async function applyQualityPolicy(batchId: Types.ObjectId, ownerUser: Types.ObjectId, session?: ClientSession) {
  const b = await ProductBatch.findById(batchId).session(session ?? null).lean();
  if (!b) return;
  if (qualityModeFor(b.category) === 'self') {
    await transition({ def: batchQualityWorkflow, model: ProductBatch, entityType: 'batch', id: b._id, action: 'approve', actor: SYSTEM, reason: 'Self-declared; automated checks passed', set: { approvedAt: new Date() }, session });
    await afterBatchApproved(b._id, session);
  } else {
    const listing = await Inventory.findById(b.listing, 'productName').session(session ?? null).lean();
    await verification.openCase({ type: 'batch', id: b._id }, ownerUser, `Batch ${b.code} · ${listing?.productName ?? ''}`, session);
  }
}

/** Adds a newly approved lot to stock once (never twice, even if approved again later). */
async function afterBatchApproved(batchId: Types.ObjectId, session?: ClientSession) {
  const b = await ProductBatch.findOneAndUpdate({ _id: batchId, addToStock: true, stockAdded: false }, { $set: { stockAdded: true } }, { new: true, session });
  if (b && b.quantity > 0) await Inventory.updateOne({ _id: b.listing }, { $inc: { quantityAvailable: b.quantity } }, { session });
}

async function ownedListing(userId: string, listingId: string, session?: ClientSession) {
  const farmer = await Farmer.findOne({ user: userId }, '_id user').session(session ?? null).lean();
  if (!farmer) throw ApiError.notFound('Farmer profile not found');
  const listing = await Inventory.findOne({ _id: listingId, farmer: farmer._id }).session(session ?? null);
  if (!listing) throw ApiError.notFound('Listing not found');
  return { farmer, listing };
}

export interface BatchInput {
  harvestDate?: Date;
  processedDate?: Date;
  expiryDate?: Date;
  quantity: number;
  addToStock?: boolean;
  storage?: string;
  notes?: string;
  organicClaim?: boolean;
}

/** Records a new harvest for a listing and sends it through the quality policy. */
export async function createBatch(userId: string, listingId: string, input: BatchInput, session?: ClientSession) {
  const run = async (s?: ClientSession) => {
    const { farmer, listing } = await ownedListing(userId, listingId, s);
    if (listing.workflow?.state === 'ARCHIVED') throw ApiError.conflict('Restore this listing before adding a harvest');
    const dates = listing.productType === 'fresh' ? { harvestDate: input.harvestDate } : { processedDate: input.processedDate, expiryDate: input.expiryDate };
    const errors = batchDateErrors(listing.productType, dates);
    if (errors.length) throw ApiError.badRequest('Please check the highlighted fields', errors);
    await assertOrganicAllowed(farmer._id, input.organicClaim);
    const [batch] = await ProductBatch.create(
      [
        {
          listing: listing._id,
          farm: listing.farm,
          farmer: farmer._id,
          product: listing.product,
          productType: listing.productType,
          category: listing.category,
          code: newBatchCode(),
          ...dates,
          quantity: input.quantity,
          addToStock: input.addToStock ?? true,
          storage: input.storage,
          notes: input.notes,
          organicClaim: !!input.organicClaim,
        },
      ],
      { session: s },
    );
    const actor = { id: userId, role: 'farmer' };
    await transition({ def: batchQualityWorkflow, model: ProductBatch, entityType: 'batch', id: batch._id, action: 'submit', actor, session: s });
    await applyQualityPolicy(batch._id, farmer.user, s);
    // A listing that ran out of in-date batches comes back with a new harvest.
    if (listing.workflow?.state === 'EXPIRED' || listing.workflow?.state === 'ACTION_REQUIRED' || listing.workflow?.state === 'REJECTED') {
      await listingTransition(listing._id, 'submit', actor, { session: s });
      await validateListing(listing._id, s);
    } else {
      await reconcileListing(listing._id, s);
    }
    return batch._id;
  };
  const id = session ? await run(session) : await withTransaction(run);
  void invalidateRecommendations();
  return id;
}

/**
 * Edits a batch. On an APPROVED batch, changing a critical field (dates, organic claim) or
 * raising the quantity by more than the configured share requires a new quality check.
 */
export async function updateBatch(userId: string, batchId: string, input: Partial<BatchInput>) {
  await withTransaction(async (session) => {
    const batch = await ProductBatch.findById(batchId).session(session ?? null);
    if (!batch) throw ApiError.notFound('Batch not found');
    const { farmer } = await ownedListing(userId, String(batch.listing), session);
    const state = batch.workflow.state as BatchState;
    if (state === 'EXPIRED') throw ApiError.conflict('This batch has expired. Record a new harvest instead.');

    const dates = {
      harvestDate: input.harvestDate ?? batch.harvestDate,
      processedDate: input.processedDate ?? batch.processedDate,
      expiryDate: input.expiryDate ?? batch.expiryDate,
    };
    const errors = batchDateErrors(batch.productType, batch.productType === 'fresh' ? { harvestDate: dates.harvestDate } : { processedDate: dates.processedDate, expiryDate: dates.expiryDate });
    if (errors.length) throw ApiError.badRequest('Please check the highlighted fields', errors);
    if (input.organicClaim !== undefined) await assertOrganicAllowed(farmer._id, input.organicClaim);

    const before = { harvestDate: batch.harvestDate, processedDate: batch.processedDate, expiryDate: batch.expiryDate, organicClaim: batch.organicClaim, quantity: batch.quantity };
    const changed: string[] = [];
    for (const f of REVALIDATION.criticalFields) {
      if (input[f] !== undefined && String(input[f]) !== String(batch[f] ?? '')) changed.push(f);
    }
    const bigIncrease = input.quantity !== undefined && batch.quantity > 0 && input.quantity > batch.quantity * (1 + REVALIDATION.quantityIncreasePct / 100);
    batch.set({ ...input, ...(batch.productType === 'fresh' ? { harvestDate: dates.harvestDate } : { processedDate: dates.processedDate, expiryDate: dates.expiryDate }) });
    await batch.save({ session });
    const actor = { id: userId, role: 'farmer' };
    await recordAudit({ actor, action: 'batch.update', entity: { type: 'batch', id: batch._id }, before, after: { harvestDate: batch.harvestDate, processedDate: batch.processedDate, expiryDate: batch.expiryDate, organicClaim: batch.organicClaim, quantity: batch.quantity } }, session);

    const needsCheck = changed.length > 0 || bigIncrease;
    if (state === 'APPROVED' && needsCheck) {
      const why = changed.length ? `Changed after approval: ${changed.join(', ')}` : `Quantity raised by more than ${REVALIDATION.quantityIncreasePct}%`;
      await transition({ def: batchQualityWorkflow, model: ProductBatch, entityType: 'batch', id: batch._id, action: 'require_reinspection', actor: SYSTEM, reason: why, session });
      await transition({ def: batchQualityWorkflow, model: ProductBatch, entityType: 'batch', id: batch._id, action: 'submit', actor, session });
      await applyQualityPolicy(batch._id, farmer.user, session);
    } else if (['SUBMITTED', 'UNDER_REVIEW', 'REJECTED', 'REINSPECTION_REQUIRED'].includes(state)) {
      // Corrected before or after a decision: (re)submit so reviewers see the new details.
      await transition({ def: batchQualityWorkflow, model: ProductBatch, entityType: 'batch', id: batch._id, action: 'submit', actor, session });
      await applyQualityPolicy(batch._id, farmer.user, session);
    }
    const listing = await Inventory.findById(batch.listing, 'workflow').session(session ?? null).lean();
    if (listing && ['ACTION_REQUIRED', 'REJECTED'].includes(listing.workflow?.state)) {
      await listingTransition(batch.listing, 'submit', actor, { session });
      await validateListing(batch.listing, session);
    } else {
      await reconcileListing(batch.listing, session);
    }
  });
  void invalidateRecommendations();
}

// ─── Listings ────────────────────────────────────────────────────────────────

/**
 * SUBMITTED → VALIDATING → (ACTION_REQUIRED | QUALITY_REVIEW → …). Automated checks on the
 * offer itself; quality is decided per batch.
 */
export async function validateListing(listingId: Types.ObjectId | string, session?: ClientSession) {
  const listing = await Inventory.findById(listingId).session(session ?? null);
  if (!listing) return;
  await listingTransition(listing._id, 'validate', SYSTEM, { session });
  const problems: string[] = [];
  const [product, farm, batches] = await Promise.all([
    Product.findById(listing.product, 'isActive').session(session ?? null).lean(),
    Farm.findOne({ _id: listing.farm, farmer: listing.farmer }, '_id').session(session ?? null).lean(),
    ProductBatch.countDocuments({ listing: listing._id, 'workflow.state': { $nin: ['REJECTED', 'EXPIRED'] } }).session(session ?? null),
  ]);
  if (!product?.isActive) problems.push('the product is no longer in the catalogue');
  if (!farm) problems.push('the farm was not found');
  if (!(listing.price >= 1)) problems.push('set a price');
  if (listing.unit === 'packet' && !listing.packSizeGrams) problems.push('enter the packet weight');
  if (batches === 0) problems.push('add a harvest batch');
  if (!listing.images?.length) problems.push('add a photo of your produce');
  const away = listing.photoChecks?.find((c) => c.status === 'away');
  if (away) problems.push(`a photo was taken ${formatDistance(away.distanceM ?? 0)} from your farm: take one at the farm`);
  if (problems.length) {
    await listingTransition(listing._id, 'validation_failed', SYSTEM, { reason: `Please fix: ${problems.join('; ')}`, session });
    return;
  }
  await listingTransition(listing._id, 'await_quality', SYSTEM, { session });
  await reconcileListing(listing._id, session);
}

export interface DraftInput {
  photoDevice?: DeviceFix[];
  farm?: string;
  product: string;
  price: number;
  unit: string;
  packSizeGrams?: number;
  minOrderQty?: number;
  packaging?: string;
  description?: string;
  images?: string[];
}

/** A listing saved as a draft (not on sale, no batch yet). */
export async function createDraft(userId: string, input: DraftInput) {
  const farmer = await Farmer.findOne({ user: userId }, '_id').lean();
  if (!farmer) throw ApiError.notFound('Farmer profile not found');
  let farm;
  if (input.farm) farm = await Farm.findOne({ _id: input.farm, farmer: farmer._id });
  else {
    const farms = await Farm.find({ farmer: farmer._id }).limit(2);
    if (farms.length > 1) throw ApiError.badRequest('Choose which farm this product comes from', [{ field: 'farm', message: 'Select a farm' }]);
    farm = farms[0];
  }
  if (!farm) throw ApiError.badRequest('Register your farm before adding products');
  const product = await Product.findOne({ _id: input.product, isActive: true });
  if (!product) throw ApiError.notFound('Product not found in catalogue');
  if (await Inventory.exists({ farm: farm._id, product: product._id })) {
    throw ApiError.conflict(`You already list ${product.name} from ${farm.name}. Update that listing instead.`);
  }
  const doc = await Inventory.create({
    farmer: farmer._id,
    farm: farm._id,
    product: product._id,
    productName: product.name,
    productType: product.type,
    category: product.category,
    city: farm.city,
    farmLocation: farm.location,
    price: input.price,
    unit: input.unit,
    packSizeGrams: input.packSizeGrams,
    minOrderQty: input.minOrderQty,
    packaging: input.packaging,
    description: input.description,
    images: input.images ?? [],
    // Drafts may hold a photo taken elsewhere; validation then asks for one taken at the farm.
    photoChecks: input.images?.length ? await checkPhotos(input.images, fromPoint(farm.location), input.photoDevice) : undefined,
    quantityAvailable: 0,
    isActive: false,
    organicClaim: false,
  });
  await WorkflowEvent.create({ workflow: 'listing', workflowVersion: listingWorkflow.version, entityType: 'listing', entityId: doc._id, action: 'create', from: 'DRAFT', to: 'DRAFT', version: 0, actor: { id: userId, role: 'farmer' } });
  return doc._id;
}

/** Farmer actions on a listing: submit, publish, pause, archive, restore. */
export async function listingAction(userId: string, listingId: string, action: 'submit' | 'publish' | 'pause' | 'archive' | 'restore') {
  await withTransaction(async (session) => {
    const { listing } = await ownedListing(userId, listingId, session);
    const actor = { id: userId, role: 'farmer' };
    if (action === 'publish') {
      const farm = await Farm.findById(listing.farm, 'isActive').session(session ?? null).lean();
      if (!farm?.isActive) throw ApiError.conflict('This farm is paused. Re-open the farm before publishing listings.');
      if (!listing.activeBatch) throw ApiError.conflict('Add a harvest batch that has passed its quality check first');
    }
    if (action === 'archive' && listing.quantityReserved > 0) {
      throw ApiError.conflict('This listing has items reserved in open orders. Pause it instead.');
    }
    await listingTransition(listing._id, action, actor, {
      session,
      set: action === 'pause' ? { autoPublish: false } : action === 'publish' || action === 'submit' ? { autoPublish: true } : undefined,
    });
    if (action === 'submit') await validateListing(listing._id, session);
  });
  void invalidateRecommendations();
}

/** Batches and history of one listing, for its owner. */
export async function listingDetails(userId: string, listingId: string) {
  const { listing } = await ownedListing(userId, listingId);
  const shelf = await shelfLifeOf(listing.product);
  const batches = await ProductBatch.find({ listing: listing._id }).sort({ createdAt: -1 }).limit(50).lean();
  const state = (listing.workflow?.state ?? 'DRAFT') as ListingState;
  return {
    state,
    reason: listing.workflow?.reason,
    version: listing.workflow?.version ?? 0,
    activeBatch: listing.activeBatch ? String(listing.activeBatch) : null,
    actions: availableActions(listingWorkflow, state, 'farmer'),
    batches: batches.map((b) => ({
      id: String(b._id),
      code: b.code,
      harvestDate: b.harvestDate,
      processedDate: b.processedDate,
      expiryDate: b.expiryDate,
      sellableUntil: batchSellableUntil(b, shelf),
      quantity: b.quantity,
      storage: b.storage,
      notes: b.notes,
      organicClaim: b.organicClaim,
      state: b.workflow.state,
      reason: b.workflow.reason,
      qualityMode: qualityModeFor(b.category),
      onSale: String(b._id) === String(listing.activeBatch),
      createdAt: b.createdAt,
    })),
    history: await history('listing', listing._id),
  };
}

export async function batchDetails(userId: string, batchId: string) {
  const b = await ProductBatch.findById(batchId).lean();
  if (!b) throw ApiError.notFound('Batch not found');
  await ownedListing(userId, String(b.listing));
  return { ...b, id: String(b._id), history: await history('batch', b._id) };
}

// ─── Hooks used by the existing inventory service ────────────────────────────

/**
 * Existing "add product" form: the listing is created with its first harvest's dates. Record that
 * harvest as the first batch (its quantity is already the listing's stock) and run the flow.
 */
export async function afterLegacyCreate(userId: string, listingId: Types.ObjectId, opts: { publish: boolean }) {
  await withTransaction(async (session) => {
    const listing = await Inventory.findById(listingId).session(session ?? null);
    if (!listing) return;
    await Inventory.updateOne({ _id: listingId }, { $set: { isActive: false, autoPublish: opts.publish } }, { session });
    await createBatch(
      userId,
      String(listingId),
      { harvestDate: listing.harvestDate, processedDate: listing.processedDate, expiryDate: listing.expiryDate, quantity: listing.quantityAvailable, addToStock: false, organicClaim: listing.organicClaim },
      session,
    );
    await listingTransition(listing._id, 'submit', { id: userId, role: 'farmer' }, { session });
    await validateListing(listing._id, session);
  });
}

/**
 * Existing "edit product" form. New harvest / expiry dates mean a new harvest: record a new batch.
 * `isActive` maps onto publish / pause. Other fields are plain edits of the offer.
 */
export async function afterLegacyUpdate(userId: string, listingId: string, input: { harvestDate?: Date; processedDate?: Date; expiryDate?: Date; organicClaim?: boolean; isActive?: boolean }) {
  const listing = await Inventory.findById(listingId).lean();
  if (!listing) return;
  const datesChanged = (['harvestDate', 'processedDate', 'expiryDate'] as const).some((f) => input[f] && String(new Date(input[f]!)) !== String(listing[f] ? new Date(listing[f]!) : ''));
  const active = listing.activeBatch ? await ProductBatch.findById(listing.activeBatch).lean() : null;
  if (datesChanged || (input.organicClaim !== undefined && input.organicClaim !== (active?.organicClaim ?? listing.organicClaim))) {
    await createBatch(userId, listingId, {
      harvestDate: input.harvestDate ?? listing.harvestDate,
      processedDate: input.processedDate ?? listing.processedDate,
      expiryDate: input.expiryDate ?? listing.expiryDate,
      quantity: 0,
      addToStock: false,
      organicClaim: input.organicClaim ?? active?.organicClaim ?? false,
    });
  }
  if (input.isActive !== undefined) {
    const state = (await Inventory.findById(listingId, 'workflow').lean())?.workflow?.state;
    if (input.isActive && state === 'PAUSED') await listingAction(userId, listingId, 'publish');
    else if (input.isActive && state === 'APPROVED') await listingAction(userId, listingId, 'publish');
    else if (!input.isActive && (state === 'PUBLISHED' || state === 'APPROVED')) await listingAction(userId, listingId, 'pause');
    else if (input.isActive && state !== 'PUBLISHED') {
      // Keep the farmer's intent: it goes on sale once a batch is approved.
      await Inventory.updateOne({ _id: listingId }, { $set: { autoPublish: true } });
    }
  }
}

/** A paused farm pauses its listings (they stay paused when the farm reopens). */
export async function pauseFarmListings(farmId: Types.ObjectId) {
  // Listings still in a check would otherwise go on sale when their batch is approved.
  await Inventory.updateMany({ farm: farmId, 'workflow.state': { $nin: ['PUBLISHED', 'APPROVED'] } }, { $set: { autoPublish: false } });
  const rows = await Inventory.find({ farm: farmId, 'workflow.state': { $in: ['PUBLISHED', 'APPROVED'] } }, '_id').lean();
  for (const r of rows) {
    await withTransaction(async (session) => {
      await listingTransition(r._id, 'pause', SYSTEM, { reason: 'Farm paused', set: { autoPublish: false }, session });
    });
  }
}

// ─── Verification subject: batch quality (used when a category needs admin review) ──────

verification.registerSubject({
  type: 'batch',
  label: 'Harvest batch',
  workflow: batchQualityWorkflow,
  model: ProductBatch,
  async describe(id) {
    const b = await ProductBatch.findById(id).lean();
    if (!b) throw ApiError.notFound('Batch not found');
    const listing = await Inventory.findById(b.listing, 'productName price unit images farm').populate<{ farm: { name: string } }>('farm', 'name').lean();
    return { code: b.code, product: listing?.productName, farm: listing?.farm?.name, harvestDate: b.harvestDate, processedDate: b.processedDate, expiryDate: b.expiryDate, quantity: b.quantity, unit: listing?.unit, storage: b.storage, notes: b.notes, organicClaim: b.organicClaim, images: listing?.images };
  },
  async afterDecision(id, action, _actor, session) {
    const b = await ProductBatch.findById(id, 'listing').session(session ?? null).lean();
    if (!b) return;
    if (action === 'approve') {
      await ProductBatch.updateOne({ _id: id }, { $set: { approvedAt: new Date() } }, { session });
      await afterBatchApproved(b._id, session);
    }
    await reconcileListing(b.listing, session);
    void invalidateRecommendations();
  },
});

// ─── Jobs ────────────────────────────────────────────────────────────────────

/** Expires batches past their date and updates their listings (hourly). */
export async function expireBatches(now = new Date()) {
  const open = await ProductBatch.find({ 'workflow.state': { $in: ['NOT_INSPECTED', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REINSPECTION_REQUIRED'] } }, 'product productType harvestDate expiryDate listing')
    // Oldest first, so the lots most likely past their date are always checked.
    .sort({ harvestDate: 1, expiryDate: 1 })
    .limit(5000)
    .lean();
  const shelf = new Map<string, number>();
  let n = 0;
  for (const b of open) {
    const key = String(b.product);
    if (!shelf.has(key)) shelf.set(key, await shelfLifeOf(b.product));
    const until = batchSellableUntil(b, shelf.get(key)!);
    if (!until || until.getTime() > now.getTime()) continue;
    try {
      await withTransaction(async (session) => {
        await transition({ def: batchQualityWorkflow, model: ProductBatch, entityType: 'batch', id: b._id, action: 'expire', actor: SYSTEM, reason: 'Past its date', session });
        await verification.syncCase({ type: 'batch', id: b._id }, b._id, 'Harvest batch', 'EXPIRED', session).catch(() => undefined);
        await reconcileListing(b.listing, session);
      });
      n++;
    } catch (err) {
      logger.warn(`batch ${b._id} not expired: ${(err as Error).message}`);
    }
  }
  if (n) void invalidateRecommendations();
  return n;
}
