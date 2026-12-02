import { checkPhotos, formatDistance, type DeviceFix } from './photo-geo.service';
import { fromPoint } from '../core/geo';
import type { FilterQuery, Types } from 'mongoose';
import { Inventory, type IInventory, type InventoryDocument } from '../models/Inventory';
import { Farm } from '../models/Farm';
import { Product, type ProductDocument } from '../models/Product';
import { ApiError } from '../utils/ApiError';
import { invalidateRecommendations } from '../config/cache';
import { escapeRegex, pageMeta, skipFor } from '../utils/pagination';
import { requireFarmer, LOW_STOCK_MULTIPLIER } from './farmer.service';
import { afterLegacyCreate, afterLegacyUpdate, assertOrganicAllowed, batchDateErrors } from '../modules/listings';
import type {
  InventoryInput,
  InventoryUpdate,
  ListMyInventoryQuery,
} from '../validators/inventory.validator';


type DateFields = Pick<IInventory, 'harvestDate' | 'processedDate' | 'expiryDate' | 'unit' | 'packSizeGrams'>;

/** Business rules that differ between fresh and dry produce (the batch rules, plus packet weight). */
function assertTypeRules(type: ProductDocument['type'], v: DateFields) {
  const details = batchDateErrors(type, v);
  if (v.unit === 'packet' && !v.packSizeGrams) {
    details.push({ field: 'packSizeGrams', message: 'Enter the packet weight in grams' });
  }
  if (details.length) throw ApiError.badRequest('Please check the highlighted fields', details);
}

export async function listMine(userId: string, q: ListMyInventoryQuery) {
  const farmer = await requireFarmer(userId);
  const filter: FilterQuery<IInventory> = { farmer: farmer._id };

  if (q.type) filter.productType = q.type;
  if (q.q) filter.productName = new RegExp(escapeRegex(q.q), 'i');
  switch (q.status) {
    case 'active':
      Object.assign(filter, { isActive: true, quantityAvailable: { $gt: 0 } });
      break;
    case 'out':
      Object.assign(filter, { isActive: true, quantityAvailable: { $lte: 0 } });
      break;
    case 'inactive':
      filter.isActive = false;
      break;
    // Workflow views: what needs the farmer, what waits for a quality check, what ran out of date.
    case 'draft':
      filter['workflow.state'] = 'DRAFT';
      break;
    case 'review':
      filter['workflow.state'] = { $in: ['SUBMITTED', 'VALIDATING', 'QUALITY_REVIEW'] };
      break;
    case 'attention':
      filter['workflow.state'] = { $in: ['ACTION_REQUIRED', 'REJECTED'] };
      break;
    case 'expired':
      filter['workflow.state'] = 'EXPIRED';
      break;
    case 'low':
      Object.assign(filter, {
        isActive: true,
        quantityAvailable: { $gt: 0 },
        $expr: { $lte: ['$quantityAvailable', { $multiply: ['$minOrderQty', LOW_STOCK_MULTIPLIER] }] },
      });
      break;
  }

  const [items, total] = await Promise.all([
    Inventory.find(filter)
      .populate('product', 'name localName slug image type category defaultUnit')
      .populate('farm', 'name')
      .sort({ isActive: -1, updatedAt: -1 })
      .skip(skipFor(q.page, q.limit))
      .limit(q.limit),
    Inventory.countDocuments(filter),
  ]);
  return { items, meta: pageMeta(q.page, q.limit, total) };
}

export async function getMine(userId: string, id: string): Promise<InventoryDocument> {
  const farmer = await requireFarmer(userId);
  const item = await Inventory.findOne({ _id: id, farmer: farmer._id })
    .populate('product', 'name localName slug image type category defaultUnit shelfLifeDays')
    .populate('farm', 'name');
  if (!item) throw ApiError.notFound('Listing not found');
  return item;
}

/**
 * Where each photo was taken vs the farm. A photo taken away from the farm is refused: customers
 * must see the farmer's own produce, photographed at the farm.
 */
async function farmPhotoChecks(images: string[], farmLocation: { coordinates: [number, number] }, devices?: DeviceFix[]) {
  const checks = await checkPhotos(images, fromPoint(farmLocation), devices);
  const away = checks.find((c) => c.status === 'away');
  if (away) {
    const msg = `A photo was taken ${formatDistance(away.distanceM ?? 0)} from your farm. Take the photo of your produce at the farm.`;
    throw new ApiError(400, 'PHOTO_AWAY', msg, [{ field: 'images', message: msg }]);
  }
  return checks;
}

export async function create(userId: string, input: InventoryInput) {
  const farmer = await requireFarmer(userId);

  // Resolve the farm: explicit id, or the farmer's only farm.
  let farm;
  if (input.farm) {
    farm = await Farm.findOne({ _id: input.farm, farmer: farmer._id });
    if (!farm) throw ApiError.notFound('Farm not found');
  } else {
    const farms = await Farm.find({ farmer: farmer._id }).limit(2);
    if (farms.length === 0) throw ApiError.badRequest('Register your farm location before adding products');
    if (farms.length > 1) throw ApiError.badRequest('Choose which farm this product comes from', [{ field: 'farm', message: 'Select a farm' }]);
    farm = farms[0];
  }

  const product = await Product.findOne({ _id: input.product, isActive: true });
  if (!product) throw ApiError.notFound('Product not found in catalogue');

  assertTypeRules(product.type, input);

  if (await Inventory.exists({ farm: farm._id, product: product._id })) {
    throw ApiError.conflict(`You already list ${product.name} from ${farm.name}. Update that listing instead.`);
  }
  await assertOrganicAllowed(farmer._id, input.organicClaim);

  const { farm: _f, product: _p, photoDevice, ...rest } = input;
  const photoChecks = rest.images?.length ? await farmPhotoChecks(rest.images, farm.location, photoDevice) : undefined;
  const doc = await Inventory.create({
    ...rest,
    photoChecks,
    // Clear fields that do not apply to this product type.
    ...(product.type === 'fresh'
      ? { processedDate: undefined, expiryDate: undefined }
      : { harvestDate: undefined }),
    farmer: farmer._id,
    farm: farm._id,
    product: product._id,
    productName: product.name,
    productType: product.type,
    category: product.category,
    city: farm.city,
    farmLocation: farm.location,
    isActive: false,
  });
  // The first harvest becomes the listing's first batch; the listing goes through validation and
  // the quality policy, and is put on sale when approved (a listing on a paused farm stays paused).
  try {
    await afterLegacyCreate(userId, doc._id, { publish: farm.isActive ? (input.isActive ?? true) : false });
  } catch (err) {
    await Inventory.deleteOne({ _id: doc._id });
    throw err;
  }
  void invalidateRecommendations();
  return getMine(userId, doc.id);
}

export async function update(userId: string, id: string, input: InventoryUpdate) {
  const item = await getMine(userId, id);
  const productType = item.productType;

  const merged: DateFields = {
    harvestDate: input.harvestDate ?? item.harvestDate,
    processedDate: input.processedDate ?? item.processedDate,
    expiryDate: input.expiryDate ?? item.expiryDate,
    unit: input.unit ?? item.unit,
    packSizeGrams: input.packSizeGrams ?? item.packSizeGrams,
  };
  // Only re-check date rules when something relevant changed (old harvest dates stay valid).
  if (input.harvestDate || input.processedDate || input.expiryDate || input.unit || input.packSizeGrams) {
    assertTypeRules(productType, merged);
  }

  if (input.isActive === true) {
    const farm = await Farm.findById(item.farm);
    if (farm && !farm.isActive) throw ApiError.conflict('This farm is paused. Re-open the farm before publishing listings.');
  }
  if (input.organicClaim) await assertOrganicAllowed(item.farmer as Types.ObjectId, true);

  // Harvest dates, the organic claim and on/off belong to batches and the listing workflow.
  const { harvestDate, processedDate, expiryDate, organicClaim, isActive, quantityWas, quantityAvailable, photoDevice, ...offer } = input;
  if (offer.images) item.set('photoChecks', await farmPhotoChecks(offer.images, item.farmLocation, photoDevice));
  // Stock is written atomically and only if unchanged since the farmer loaded it.
  if (quantityAvailable !== undefined && quantityAvailable !== item.quantityAvailable) {
    if (quantityWas !== undefined && quantityWas !== item.quantityAvailable) throw stockChanged(item.quantityAvailable);
    await setStockIfUnchanged(item.farmer as Types.ObjectId, id, quantityAvailable, item.quantityAvailable);
  }
  item.set(offer);
  await item.save();
  await afterLegacyUpdate(userId, id, { harvestDate, processedDate, expiryDate, organicClaim, isActive });
  void invalidateRecommendations();
  return getMine(userId, id);
}

/** The stock changed (orders, harvests) after the farmer loaded it: refuse instead of overwriting. */
function stockChanged(current: number) {
  return new ApiError(409, 'STOCK_CHANGED', `Stock changed to ${current} while you were editing (orders or a new harvest). Check the number and save again.`, [
    { field: 'quantityAvailable', message: `Now ${current}` },
  ]);
}

/** Sets stock to a number, but only if it is still what the farmer saw (when given). */
async function setStockIfUnchanged(farmerId: Types.ObjectId, id: string, quantity: number, expected?: number) {
  const res = await Inventory.findOneAndUpdate(
    { _id: id, farmer: farmerId, ...(expected !== undefined ? { quantityAvailable: expected } : {}) },
    { $set: { quantityAvailable: quantity } },
    { new: true },
  );
  if (res) return;
  const current = await Inventory.findOne({ _id: id, farmer: farmerId }, 'quantityAvailable').lean();
  if (!current) throw ApiError.notFound('Listing not found');
  throw stockChanged(current.quantityAvailable);
}

/**
 * Atomic stock change. `add` may be negative (e.g. -5 after selling offline);
 * the conditional filter guarantees stock never drops below zero even under concurrency.
 */
export async function adjustStock(userId: string, id: string, mode: 'set' | 'add', quantity: number, expected?: number) {
  const farmer = await requireFarmer(userId);

  if (mode === 'set') {
    if (quantity < 0) throw ApiError.badRequest('Quantity cannot be negative');
    await setStockIfUnchanged(farmer._id as Types.ObjectId, id, quantity, expected);
  } else {
    const res = await Inventory.findOneAndUpdate(
      { _id: id, farmer: farmer._id, ...(quantity < 0 ? { quantityAvailable: { $gte: -quantity } } : {}) },
      { $inc: { quantityAvailable: quantity } },
      { new: true },
    );
    if (!res) {
      const exists = await Inventory.exists({ _id: id, farmer: farmer._id });
      throw exists ? ApiError.conflict('Not enough stock to remove that quantity') : ApiError.notFound('Listing not found');
    }
  }
  void invalidateRecommendations();
  return getMine(userId, id);
}

export async function remove(userId: string, id: string) {
  const item = await getMine(userId, id);
  if (item.quantityReserved > 0) {
    throw ApiError.conflict('This listing has items reserved in open orders. Pause it instead of deleting.');
  }
  await item.deleteOne();
  void invalidateRecommendations();
}
