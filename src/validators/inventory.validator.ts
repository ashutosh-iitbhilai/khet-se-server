import { z } from 'zod';
import { UNITS } from '../models/Product';
import { dateInput, idParams, imageRef, latitude, longitude, objectId, pagination } from './common';

const quantity = z.coerce.number().min(0, 'Quantity cannot be negative').max(100000);

/** The farmer's own photos of this produce: at least one, never the catalogue's stock picture. */
const ownPhotos = z
  .array(imageRef)
  .min(1, 'Add at least one photo of your produce')
  .max(6, 'At most 6 photos')
  .refine((list) => list.every((u) => !u.startsWith('/images/')), 'Use your own photo of the produce, not the catalogue picture');

/** Where the phone was when the farmer took each photo in the app (used if the photo has no GPS tag). */
export const photoDevice = z
  .array(z.object({ url: z.string().trim().url().max(500), lat: latitude, lng: longitude, accuracyM: z.coerce.number().min(0).max(100000).optional() }))
  .max(6)
  .optional();

const inventoryBody = z.object({
  farm: objectId.optional(), // defaults to the farmer's only farm
  product: objectId,
  price: z.coerce.number().min(1, 'Price must be at least ₹1').max(100000),
  unit: z.enum(UNITS),
  packSizeGrams: z.coerce.number().int().min(1).max(50000).optional(),
  quantityAvailable: quantity,
  minOrderQty: z.coerce.number().min(0.1).max(1000).optional(),
  harvestDate: dateInput.optional(),
  processedDate: dateInput.optional(),
  expiryDate: dateInput.optional(),
  packaging: z.string().trim().max(120).optional(),
  description: z.string().trim().max(600).optional(),
  images: ownPhotos,
  photoDevice,
  organicClaim: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

export const createInventorySchema = z.object({ body: inventoryBody });

// Product and farm are fixed once listed — create a new listing instead.
// `quantityWas`: the stock the farmer saw. A new stock number is refused (409 STOCK_CHANGED) if
// orders or harvests changed it since, so a stale screen can't overwrite real stock.
export const updateInventorySchema = z.object({
  params: idParams,
  body: inventoryBody.omit({ product: true, farm: true }).partial().extend({ quantityWas: quantity.optional() }),
});

export const adjustStockSchema = z.object({
  params: idParams,
  body: z.object({
    mode: z.enum(['set', 'add']),
    quantity: z.coerce.number().min(-100000).max(100000),
    // For "set": the stock the farmer saw. Refused (409 STOCK_CHANGED) if it changed since.
    expected: quantity.optional(),
  }),
});

export const inventoryIdSchema = z.object({ params: idParams });

export const listMyInventorySchema = z.object({
  query: z.object({
    status: z.enum(['all', 'active', 'low', 'out', 'inactive', 'draft', 'review', 'attention', 'expired']).default('all'),
    type: z.enum(['fresh', 'dry']).optional(),
    q: z.string().trim().max(60).optional(),
    ...pagination,
  }),
});

export type InventoryInput = z.infer<typeof inventoryBody>;
export type InventoryUpdate = z.infer<typeof updateInventorySchema>['body'];
export type ListMyInventoryQuery = z.infer<typeof listMyInventorySchema>['query'];
