import { Schema, model, type HydratedDocument, type Types } from 'mongoose';
import { jsonTransform, pointSchema, type GeoPoint } from './common';
import { PRODUCT_TYPES, UNITS, type ProductType, type Unit } from './Product';
import { workflowField, type WorkflowState } from '../core/workflow';
import { listingWorkflow, type ListingState } from '../modules/listings/definitions';

/**
 * A farmer's listing of a catalogue product at one farm: price, stock and freshness.
 * Product name/type and farm location/city are denormalised so listing queries
 * (including $geoNear) never need joins for filtering.
 */
export interface IInventory {
  farmer: Types.ObjectId;
  farm: Types.ObjectId;
  product: Types.ObjectId;

  // Denormalised for fast filtering / sorting
  productName: string;
  productType: ProductType;
  category: string;
  city: string;
  farmLocation: GeoPoint;

  price: number; // INR per `unit`
  unit: Unit;
  /** For packets: net weight in grams (e.g. 250). */
  packSizeGrams?: number;
  quantityAvailable: number; // in `unit`s
  quantityReserved: number; // held by unpaid / unconfirmed orders
  minOrderQty: number;

  // Fresh produce
  harvestDate?: Date;
  // Dry produce
  processedDate?: Date;
  expiryDate?: Date;
  packaging?: string;

  description?: string;
  images: string[];
  /** Where each photo was taken vs the farm (photo-geo.service). */
  photoChecks?: { url: string; status: 'at_farm' | 'away' | 'no_location'; source?: 'photo' | 'device'; lat?: number; lng?: number; distanceM?: number; takenAt?: Date }[];
  /** Copied from the batch on sale; true only for a farmer with a verified organic certificate. */
  organicClaim: boolean;
  /**
   * Mirror of `workflow.state === 'PUBLISHED'`, kept in the same update. The geo indexes and the
   * shared sellable rule filter on it, so discovery and checkout did not have to change.
   */
  isActive: boolean;
  /** Listing state machine (see modules/listings). */
  workflow: WorkflowState<ListingState>;
  /** The approved batch currently on sale; its dates are copied onto the listing. */
  activeBatch?: Types.ObjectId;
  activeBatchCode?: string;
  /** Put the listing on sale as soon as a batch is approved (false after the farmer pauses it). */
  autoPublish: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type InventoryDocument = HydratedDocument<IInventory>;

const inventorySchema = new Schema<IInventory>(
  {
    farmer: { type: Schema.Types.ObjectId, ref: 'Farmer', required: true },
    farm: { type: Schema.Types.ObjectId, ref: 'Farm', required: true },
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },

    productName: { type: String, required: true },
    productType: { type: String, enum: PRODUCT_TYPES, required: true },
    category: { type: String, required: true },
    city: { type: String, required: true, lowercase: true },
    farmLocation: { type: pointSchema, required: true },

    price: { type: Number, required: true, min: 1, max: 100000 },
    unit: { type: String, enum: UNITS, required: true },
    packSizeGrams: { type: Number, min: 1, max: 50000 },
    quantityAvailable: { type: Number, required: true, min: 0 },
    quantityReserved: { type: Number, default: 0, min: 0 },
    minOrderQty: { type: Number, default: 1, min: 0.1 },

    harvestDate: Date,
    processedDate: Date,
    expiryDate: Date,
    packaging: { type: String, trim: true, maxlength: 120 },

    description: { type: String, trim: true, maxlength: 600 },
    images: { type: [String], default: [] },
    photoChecks: {
      type: [
        new Schema(
          { url: String, status: { type: String, enum: ['at_farm', 'away', 'no_location'] }, source: { type: String, enum: ['photo', 'device'] }, lat: Number, lng: Number, distanceM: Number, takenAt: Date },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    organicClaim: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    workflow: workflowField(listingWorkflow),
    activeBatch: { type: Schema.Types.ObjectId, ref: 'ProductBatch' },
    activeBatchCode: String,
    autoPublish: { type: Boolean, default: true },
  },
  { timestamps: true, toJSON: jsonTransform },
);

// One listing per product per farm — farmers update stock rather than duplicating.
inventorySchema.index({ farm: 1, product: 1 }, { unique: true });
// Listing / marketplace queries
inventorySchema.index({ product: 1, isActive: 1, quantityAvailable: 1 });
inventorySchema.index({ city: 1, productType: 1, category: 1, isActive: 1 });
inventorySchema.index({ farmer: 1, isActive: 1, updatedAt: -1 });
// Geo discovery of listings. Compound 2dsphere: active / in-stock filtering happens on index
// keys before documents are fetched (see `npm run bench`). Must stay the only 2dsphere index
// on farmLocation so $geoNear can pick it.
inventorySchema.index({ farmLocation: '2dsphere', isActive: 1, quantityAvailable: 1 });

export const Inventory = model<IInventory>('Inventory', inventorySchema, 'inventory');
