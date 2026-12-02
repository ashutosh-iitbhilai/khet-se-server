import { Schema, model, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';
import { workflowField, type WorkflowState } from '../../core/workflow';
import { batchQualityWorkflow, type BatchState } from './definitions';

/** One physical harvest (fresh) or processing run (dry) behind a listing. */
export interface IProductBatch {
  _id: Types.ObjectId;
  listing: Types.ObjectId;
  farm: Types.ObjectId;
  farmer: Types.ObjectId;
  product: Types.ObjectId;
  productType: 'fresh' | 'dry';
  category: string;
  /** Human-readable traceability code, printed on packs and shown to customers. */
  code: string;
  harvestDate?: Date;
  processedDate?: Date;
  expiryDate?: Date;
  /** Size of the lot, in the listing's unit. */
  quantity: number;
  /** Add `quantity` to the listing's stock when the batch is first approved. */
  addToStock: boolean;
  stockAdded: boolean;
  /** Its stock was taken off the listing after it expired or was rejected (done once). */
  stockRemoved?: boolean;
  storage?: string;
  notes?: string;
  organicClaim: boolean;
  workflow: WorkflowState<BatchState>;
  approvedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const batchSchema = new Schema<IProductBatch>(
  {
    listing: { type: Schema.Types.ObjectId, ref: 'Inventory', required: true },
    farm: { type: Schema.Types.ObjectId, ref: 'Farm', required: true },
    farmer: { type: Schema.Types.ObjectId, ref: 'Farmer', required: true },
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    productType: { type: String, enum: ['fresh', 'dry'], required: true },
    category: { type: String, required: true },
    code: { type: String, required: true, unique: true },
    harvestDate: Date,
    processedDate: Date,
    expiryDate: Date,
    quantity: { type: Number, required: true, min: 0, max: 100000 },
    addToStock: { type: Boolean, default: true },
    stockAdded: { type: Boolean, default: false },
    stockRemoved: { type: Boolean, default: false },
    storage: { type: String, trim: true, maxlength: 200 },
    notes: { type: String, trim: true, maxlength: 600 },
    organicClaim: { type: Boolean, default: false },
    workflow: workflowField(batchQualityWorkflow),
    approvedAt: Date,
  },
  { timestamps: true, toJSON: jsonTransform },
);
batchSchema.index({ listing: 1, createdAt: -1 });
// Expiry sweeps and the listing reconciler.
batchSchema.index({ 'workflow.state': 1, productType: 1, expiryDate: 1 });
batchSchema.index({ listing: 1, 'workflow.state': 1 });

export const ProductBatch = model<IProductBatch>('ProductBatch', batchSchema, 'productBatches');
