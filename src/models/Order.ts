import { Schema, model, type HydratedDocument, type Types } from 'mongoose';
import { jsonTransform, pointSchema, type GeoPoint } from './common';

/**
 * One customer order can include several farms. Each farm's part is a "group" that the
 * farmer accepts, packs and delivers independently. Item prices are snapshots taken at
 * checkout, so later price changes never alter an order.
 */

export const GROUP_STATUSES = ['pending', 'accepted', 'packed', 'out_for_delivery', 'delivered', 'rejected', 'cancelled'] as const;
export type GroupStatus = (typeof GROUP_STATUSES)[number];
export const CLOSED_GROUP_STATUSES: GroupStatus[] = ['delivered', 'rejected', 'cancelled'];

export const ORDER_STATUSES = ['placed', 'in_progress', 'completed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_METHODS = ['cod', 'online'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * cod_pending   — cash on delivery, not yet collected
 * pending       — online payment not completed yet (stock held until reservationExpiresAt)
 * paid          — fully paid / collected
 * refund_pending— paid, but some groups were rejected/cancelled; refundDue is owed
 * cancelled     — nothing to pay (all groups cancelled before payment)
 */
export const PAYMENT_STATUSES = ['cod_pending', 'pending', 'paid', 'refund_pending', 'cancelled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface IOrderItem {
  inventory: Types.ObjectId;
  /** Harvest batch on sale when the order was placed (traceability). */
  batch?: Types.ObjectId;
  batchCode?: string;
  product: Types.ObjectId;
  productName: string;
  image: string;
  unit: string;
  packSizeGrams?: number;
  price: number;
  quantity: number;
  lineTotal: number;
}

export interface IStatusEvent {
  status: GroupStatus;
  at: Date;
  by: 'customer' | 'farmer' | 'delivery' | 'system' | 'admin';
  note?: string;
}

/** Who carries a group to the customer: the farmer themself, or a Khet Se delivery partner. */
export const DELIVERY_MODES = ['self', 'partner'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

/** Snapshot of the assigned delivery partner, shown to the customer and the farmer. */
export interface ICourier {
  partner: Types.ObjectId;
  name: string;
  phone?: string;
  vehicle: string;
}

export interface IOrderGroup {
  _id: Types.ObjectId;
  farmer: Types.ObjectId;
  farm: Types.ObjectId;
  farmName: string;
  farmerName: string;
  farmerPhone?: string;
  items: IOrderItem[];
  subtotal: number;
  deliveryFee: number;
  total: number;
  distanceKm: number;
  status: GroupStatus;
  history: IStatusEvent[];
  /** 4-digit code the customer gives the farmer on delivery. */
  handoverCode: string;
  /** Wrong codes entered so far; at ORDERS.maxCodeAttempts the code locks. */
  codeAttempts: number;
  /** Locked after too many wrong codes — the customer must issue a new code. */
  codeLocked: boolean;
  /** The farmer must accept or decline before this, or the group is cancelled. */
  acceptBy?: Date;
  scheduledFor?: Date;
  paymentCollected: boolean;
  cancelReason?: string;
  deliveryMode: DeliveryMode;
  courier?: ICourier;
}

export interface IOrder {
  orderNumber: string;
  customer: Types.ObjectId;
  idempotencyKey: string;
  address: {
    name: string;
    phone: string;
    line1: string;
    landmark?: string;
    city: string;
    pincode: string;
    location: GeoPoint;
  };
  groups: Types.DocumentArray<IOrderGroup & Types.Subdocument>;
  itemsTotal: number;
  deliveryTotal: number;
  grandTotal: number;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  refundDue: number;
  /** Refunds paid outside the app (e.g. from the Razorpay dashboard), recorded by an admin. */
  refundsSettled?: { amount: number; reference?: string; note?: string; at: Date; by: Types.ObjectId }[];
  reservationExpiresAt?: Date | null;
  status: OrderStatus;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderDocument = HydratedDocument<IOrder>;

const itemSchema = new Schema<IOrderItem>(
  {
    inventory: { type: Schema.Types.ObjectId, ref: 'Inventory', required: true },
    batch: { type: Schema.Types.ObjectId, ref: 'ProductBatch' },
    batchCode: String,
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    productName: { type: String, required: true },
    image: { type: String, required: true },
    unit: { type: String, required: true },
    packSizeGrams: Number,
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 0.01 },
    lineTotal: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const eventSchema = new Schema<IStatusEvent>(
  {
    status: { type: String, enum: GROUP_STATUSES, required: true },
    at: { type: Date, required: true },
    by: { type: String, enum: ['customer', 'farmer', 'delivery', 'system', 'admin'], required: true },
    note: { type: String, maxlength: 300 },
  },
  { _id: false },
);

const groupSchema = new Schema<IOrderGroup>({
  farmer: { type: Schema.Types.ObjectId, ref: 'Farmer', required: true },
  farm: { type: Schema.Types.ObjectId, ref: 'Farm', required: true },
  farmName: { type: String, required: true },
  farmerName: { type: String, required: true },
  farmerPhone: String,
  items: { type: [itemSchema], required: true },
  subtotal: { type: Number, required: true },
  deliveryFee: { type: Number, required: true },
  total: { type: Number, required: true },
  distanceKm: { type: Number, required: true },
  status: { type: String, enum: GROUP_STATUSES, default: 'pending' },
  history: { type: [eventSchema], default: [] },
  handoverCode: { type: String, required: true },
  codeAttempts: { type: Number, default: 0, min: 0 },
  codeLocked: { type: Boolean, default: false },
  acceptBy: Date,
  scheduledFor: Date,
  paymentCollected: { type: Boolean, default: false },
  cancelReason: { type: String, maxlength: 300 },
  deliveryMode: { type: String, enum: DELIVERY_MODES, default: 'self' },
  courier: {
    type: new Schema<ICourier>(
      {
        partner: { type: Schema.Types.ObjectId, ref: 'DeliveryPartner', required: true },
        name: { type: String, required: true },
        phone: String,
        vehicle: { type: String, required: true },
      },
      { _id: false },
    ),
    default: undefined,
  },
});

const orderSchema = new Schema<IOrder>(
  {
    orderNumber: { type: String, required: true, unique: true },
    customer: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    idempotencyKey: { type: String, required: true },
    address: {
      name: { type: String, required: true },
      phone: { type: String, required: true },
      line1: { type: String, required: true },
      landmark: String,
      city: { type: String, required: true },
      pincode: { type: String, required: true },
      location: { type: pointSchema, required: true },
    },
    groups: { type: [groupSchema], required: true },
    itemsTotal: { type: Number, required: true },
    deliveryTotal: { type: Number, required: true },
    grandTotal: { type: Number, required: true },
    paymentMethod: { type: String, enum: PAYMENT_METHODS, required: true },
    paymentStatus: { type: String, enum: PAYMENT_STATUSES, required: true },
    refundDue: { type: Number, default: 0 },
    refundsSettled: {
      type: [
        new Schema(
          {
            amount: { type: Number, required: true, min: 0.01 },
            reference: { type: String, trim: true, maxlength: 100 },
            note: { type: String, trim: true, maxlength: 300 },
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    reservationExpiresAt: Date,
    status: { type: String, enum: ORDER_STATUSES, default: 'placed' },
  },
  { timestamps: true, toJSON: jsonTransform },
);

// Duplicate submissions (double-click, retry after timeout) map to the same order.
orderSchema.index({ customer: 1, idempotencyKey: 1 }, { unique: true });
orderSchema.index({ customer: 1, createdAt: -1 });
// Farmer queues: "my groups in status X"
orderSchema.index({ 'groups.farmer': 1, 'groups.status': 1, createdAt: -1 });
// Expiry job: unpaid online orders past their reservation window
orderSchema.index({ paymentStatus: 1, reservationExpiresAt: 1 });
// Acceptance job: pending groups past their farmer deadline
orderSchema.index({ 'groups.status': 1, 'groups.acceptBy': 1 });

export const Order = model<IOrder>('Order', orderSchema);
