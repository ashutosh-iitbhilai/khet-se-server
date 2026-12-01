/**
 * Idempotent migration of listings created before batches existed (and of listings inserted
 * directly by seed scripts). A listing is "legacy" when it has no batch and no workflow history.
 *
 *   - its harvest / processing dates become its first batch (APPROVED — it was already on sale —
 *     or EXPIRED when past its date), quantity = current stock, already counted in stock;
 *   - on sale (isActive) → PUBLISHED; paused → PAUSED; past its date → EXPIRED;
 *   - an organic claim is kept only for a farmer with a verified certificate.
 *
 * Customers see the same listings before and after (the sellable rule is unchanged).
 */
import { Inventory } from '../../models/Inventory';
import { Product } from '../../models/Product';
import { Farmer } from '../../models/Farmer';
import { WorkflowEvent } from '../../core/workflow';
import { ProductBatch } from './batch.model';
import { batchSellableUntil } from './service';
import crypto from 'crypto';

const code = () => `KSB-MIG-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

export async function migrateListings(log: (m: string) => void = () => {}) {
  const shelf = new Map((await Product.find({}, 'shelfLifeDays').lean()).map((p) => [String(p._id), p.shelfLifeDays]));
  const organicFarmers = new Set((await Farmer.find({ 'organicCertification.status': 'verified' }, '_id').lean()).map((f) => String(f._id)));
  const withBatches = new Set((await ProductBatch.distinct('listing')).map(String));
  const withHistory = new Set((await WorkflowEvent.distinct('entityId', { entityType: 'listing' })).map(String));
  const counts = { listings: 0, published: 0, paused: 0, expired: 0, organicCleared: 0, skipped: 0 };
  const now = Date.now();

  for await (const l of Inventory.find({}).lean().cursor()) {
    const id = String(l._id);
    if (withBatches.has(id) || withHistory.has(id)) {
      counts.skipped++;
      continue;
    }
    const organic = !!l.organicClaim && organicFarmers.has(String(l.farmer));
    if (l.organicClaim && !organic) counts.organicCleared++;
    const draft = { productType: l.productType, harvestDate: l.harvestDate, expiryDate: l.expiryDate };
    const until = batchSellableUntil(draft, shelf.get(String(l.product)) ?? 0);
    const inDate = !!until && until.getTime() > now;
    const batchState = inDate ? 'APPROVED' : 'EXPIRED';

    const [batch] = await ProductBatch.create([
      {
        listing: l._id, farm: l.farm, farmer: l.farmer, product: l.product, productType: l.productType, category: l.category, code: code(),
        harvestDate: l.harvestDate, processedDate: l.processedDate, expiryDate: l.expiryDate,
        quantity: l.quantityAvailable, addToStock: false, stockAdded: false, organicClaim: organic,
        workflow: { state: batchState, version: 1, updatedAt: new Date(), reason: 'Migrated from the listing' }, approvedAt: inDate ? new Date() : undefined,
      },
    ]);
    const state = !inDate ? 'EXPIRED' : l.isActive ? 'PUBLISHED' : 'PAUSED';
    await Inventory.updateOne(
      { _id: l._id },
      {
        $set: {
          workflow: { state, version: 1, updatedAt: new Date() },
          isActive: state === 'PUBLISHED', autoPublish: !!l.isActive, organicClaim: organic,
          ...(inDate ? { activeBatch: batch._id, activeBatchCode: batch.code } : {}),
        },
      },
    );
    await WorkflowEvent.create([
      { workflow: 'batch-quality', workflowVersion: 1, entityType: 'batch', entityId: batch._id, action: 'migrate', from: 'NOT_INSPECTED', to: batchState, version: 1, actor: { role: 'system' }, reason: 'Migrated from the listing' },
      { workflow: 'listing', workflowVersion: 1, entityType: 'listing', entityId: l._id, action: 'migrate', from: 'DRAFT', to: state, version: 1, actor: { role: 'system' }, reason: 'Migrated to listings and batches' },
    ]);
    counts.listings++;
    counts[state === 'PUBLISHED' ? 'published' : state === 'PAUSED' ? 'paused' : 'expired']++;
  }
  log(`Migrated ${counts.listings} listing(s): ${counts.published} on sale, ${counts.paused} paused, ${counts.expired} expired; organic claim removed from ${counts.organicCleared} without a verified certificate; ${counts.skipped} already migrated`);
  return counts;
}
