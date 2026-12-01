import type { Types } from 'mongoose';
import { Farmer, type FarmerDocument } from '../models/Farmer';
import { Farm } from '../models/Farm';
import { Inventory } from '../models/Inventory';
import { ApiError } from '../utils/ApiError';
import { invalidateRecommendations } from '../config/cache';
import { Order } from '../models/Order';
import type { ProfileInput } from '../validators/farmer.validator';
import { ensureApplicationForFarmer, legacyCertificate } from '../modules/farmer-onboarding';
import { ProductBatch, batchSellableUntil } from '../modules/listings';
import { Product } from '../models/Product';

/** Creates the farmer profile shell when a farmer account registers. Idempotent. */
export async function ensureFarmerForUser(userId: string | Types.ObjectId): Promise<FarmerDocument> {
  const farmer = (await Farmer.findOneAndUpdate(
    { user: userId },
    { $setOnInsert: { user: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  )) as FarmerDocument;
  // Every farmer has an onboarding application (a draft until submitted).
  await ensureApplicationForFarmer(farmer);
  return farmer;
}

/** Resolves the Farmer document for an authenticated farmer user. */
export async function requireFarmer(userId: string): Promise<FarmerDocument> {
  const farmer = await Farmer.findOne({ user: userId });
  if (!farmer) throw ApiError.notFound('Farmer profile not found. Please complete your profile.');
  return farmer;
}

export async function getMyProfile(userId: string) {
  const farmer = await ensureFarmerForUser(userId);
  const farms = await Farm.find({ farmer: farmer._id }).sort({ createdAt: 1 });
  return { farmer, farms };
}

export async function upsertProfile(userId: string, input: ProfileInput) {
  const farmer = await ensureFarmerForUser(userId);

  if (input.bio !== undefined) farmer.bio = input.bio;
  if (input.experienceYears !== undefined) farmer.experienceYears = input.experienceYears;
  if (input.languages) farmer.languages = input.languages;

  // `certified-organic` is shown only through a verified certificate, never self-declared.
  if (input.practices) farmer.practices = input.practices.filter((p) => p !== 'certified-organic');
  await farmer.save();

  // Certificates have their own verification workflow (any change, including the validity
  // date, goes back to review; an empty number removes it).
  if ('organicCertification' in input) {
    const c = input.organicCertification;
    const cur = farmer.organicCertification;
    const same =
      c && cur.status !== 'unsubmitted' && c.certificateNumber === cur.certificateNumber && c.issuer === cur.issuer &&
      c.documentUrl === cur.documentUrl && String(c.validUntil ?? '') === String(cur.validUntil ?? '');
    if (!same) await legacyCertificate(userId, c ?? null);
  }
  void invalidateRecommendations();
  return Farmer.findById(farmer._id);
}

/** Numbers for the farmer dashboard overview. */
export async function getOverview(userId: string) {
  const farmer = await ensureFarmerForUser(userId);
  const [farmCount, pendingOrders, activeOrders, stats] = await Promise.all([
    Farm.countDocuments({ farmer: farmer._id }),
    Order.countDocuments({
      groups: { $elemMatch: { farmer: farmer._id, status: 'pending' } },
      $or: [{ paymentMethod: 'cod' }, { paymentStatus: { $in: ['paid', 'refund_pending'] } }],
    }),
    Order.countDocuments({ groups: { $elemMatch: { farmer: farmer._id, status: { $in: ['accepted', 'packed', 'out_for_delivery'] } } } }),
    Inventory.aggregate<{ active: number; outOfStock: number; lowStock: number; inactive: number; total: number }>([
      { $match: { farmer: farmer._id } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $and: ['$isActive', { $gt: ['$quantityAvailable', 0] }] }, 1, 0] } },
          outOfStock: { $sum: { $cond: [{ $and: ['$isActive', { $lte: ['$quantityAvailable', 0] }] }, 1, 0] } },
          lowStock: {
            $sum: {
              $cond: [
                {
                  $and: [
                    '$isActive',
                    { $gt: ['$quantityAvailable', 0] },
                    { $lte: ['$quantityAvailable', { $multiply: ['$minOrderQty', LOW_STOCK_MULTIPLIER] }] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          inactive: { $sum: { $cond: ['$isActive', 0, 1] } },
        },
      },
    ]),
  ]);

  const s = stats[0] ?? { total: 0, active: 0, outOfStock: 0, lowStock: 0, inactive: 0 };
  const [byState, expiringSoon] = await Promise.all([
    Inventory.aggregate<{ _id: string; n: number }>([{ $match: { farmer: farmer._id } }, { $group: { _id: '$workflow.state', n: { $sum: 1 } } }]),
    expiringBatches(farmer._id),
  ]);
  const count = (...states: string[]) => byState.filter((x) => states.includes(x._id)).reduce((a, x) => a + x.n, 0);
  return {
    profileComplete: Boolean(farmer.bio && farmer.bio.length >= 20),
    organicStatus: farmer.organicCertification.status,
    profileStatus: farmer.profileStatus,
    profileReviewNote: farmer.profileReviewNote,
    organicReviewNote: farmer.organicCertification.reviewNote,
    farmCount,
    orders: { pending: pendingOrders, active: activeOrders },
    listings: {
      total: s.total, active: s.active, outOfStock: s.outOfStock, lowStock: s.lowStock, inactive: s.inactive,
      drafts: count('DRAFT'), inReview: count('SUBMITTED', 'VALIDATING', 'QUALITY_REVIEW'), needsAttention: count('ACTION_REQUIRED', 'REJECTED'), expired: count('EXPIRED'),
    },
    /** Batches on sale that leave sale within two days. */
    expiringSoon,
  };
}

/** A listing is "low" when it can serve this many minimum orders or fewer. */
export const LOW_STOCK_MULTIPLIER = 5;

/** Approved batches of this farmer that stop being sellable within `days`. */
async function expiringBatches(farmerId: Types.ObjectId, days = 2) {
  const batches = await ProductBatch.find({ farmer: farmerId, 'workflow.state': 'APPROVED' }, 'listing product productType harvestDate expiryDate code').limit(500).lean();
  if (!batches.length) return [];
  const shelf = new Map((await Product.find({ _id: { $in: batches.map((b) => b.product) } }, 'shelfLifeDays name').lean()).map((p) => [String(p._id), p]));
  const limit = Date.now() + days * 86_400_000;
  return batches
    .map((b) => ({ b, until: batchSellableUntil(b, shelf.get(String(b.product))?.shelfLifeDays ?? 0) }))
    .filter((x) => x.until && x.until.getTime() > Date.now() && x.until.getTime() <= limit)
    .map((x) => ({ listing: String(x.b.listing), code: x.b.code, product: shelf.get(String(x.b.product))?.name, until: x.until }));
}
