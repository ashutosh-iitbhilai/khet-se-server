import { Schema, model, type HydratedDocument, type Types } from 'mongoose';
import { jsonTransform, pointSchema, type GeoPoint } from './common';

export const VEHICLES = ['bicycle', 'bike', 'scooter', 'auto', 'van'] as const;
export type Vehicle = (typeof VEHICLES)[number];

/**
 * A delivery partner's working profile. Partners pick up parcels from farms near their base
 * and deliver them to customers. Created (empty) when someone registers as a partner; they
 * only see jobs after setting a base location and going online.
 */
export interface IDeliveryPartner {
  user: Types.ObjectId;
  vehicle: Vehicle;
  /** Where the partner usually starts from. Jobs are offered within serviceRadiusKm of it. */
  baseLocation?: GeoPoint;
  baseLabel?: string;
  serviceRadiusKm: number;
  isOnline: boolean;
  /** How many accepted-but-not-delivered jobs they may hold at once. */
  maxActiveJobs: number;
  /** Set by an admin: only approved partners are offered deliveries. Admins need no approval. */
  approvedAt?: Date | null;
  approvedBy?: Types.ObjectId | null;
  /** Live position from the partner's phone while online, and when it was last sent. */
  lastLocation?: GeoPoint;
  lastAccuracyM?: number;
  lastSeenAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type DeliveryPartnerDocument = HydratedDocument<IDeliveryPartner>;

const partnerSchema = new Schema<IDeliveryPartner>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    vehicle: { type: String, enum: VEHICLES, default: 'bike' },
    baseLocation: { type: pointSchema, default: undefined },
    baseLabel: { type: String, trim: true, maxlength: 120 },
    serviceRadiusKm: { type: Number, min: 1, max: 30, default: 10 },
    isOnline: { type: Boolean, default: false },
    maxActiveJobs: { type: Number, min: 1, max: 10, default: 3 },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    lastLocation: { type: pointSchema, default: undefined },
    lastAccuracyM: Number,
    lastSeenAt: Date,
  },
  { timestamps: true, toJSON: jsonTransform },
);
// Dispatch: online partners nearest to a farm ($geoNear needs the geo key first).
partnerSchema.index({ lastLocation: '2dsphere', isOnline: 1 });

export const DeliveryPartner = model<IDeliveryPartner>('DeliveryPartner', partnerSchema);

/** The partner profile of a user, created (empty, not approved) on first use. */
export function ensurePartner(userId: string | Types.ObjectId) {
  return DeliveryPartner.findOneAndUpdate({ user: userId }, { $setOnInsert: { user: userId } }, { upsert: true, new: true, setDefaultsOnInsert: true });
}
