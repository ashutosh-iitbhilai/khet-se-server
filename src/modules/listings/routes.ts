import { Router } from 'express';
import { z } from 'zod';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { dateInput, imageRef, objectId } from '../../validators/common';
import { photoDevice } from '../../validators/inventory.validator';
import { idempotent } from '../../core/idempotency';
import { UNITS } from '../../models/Product';
import * as svc from './service';

const ok = (data: unknown) => ({ success: true, data });
const idParams = z.object({ id: objectId });

const batchBody = z.object({
  harvestDate: dateInput.optional(),
  processedDate: dateInput.optional(),
  expiryDate: dateInput.optional(),
  quantity: z.coerce.number().min(0, 'Quantity cannot be negative').max(100000),
  addToStock: z.boolean().optional(),
  storage: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(600).optional(),
  organicClaim: z.boolean().optional(),
});

// ─── /api/batches ────────────────────────────────────────────────────────────

export const batchRoutes = Router();
batchRoutes.use(authenticate, authorize('farmer'));
batchRoutes.post(
  '/',
  idempotent,
  validate(z.object({ body: batchBody.extend({ listing: objectId }) })),
  asyncHandler(async (req, res) => {
    const { listing, ...input } = req.body;
    const id = await svc.createBatch(req.auth!.userId, listing, input);
    res.status(201).json(ok(await svc.batchDetails(req.auth!.userId, String(id))));
  }),
);
batchRoutes.get('/:id', validate(z.object({ params: idParams })), asyncHandler(async (req, res) => void res.json(ok(await svc.batchDetails(req.auth!.userId, req.params.id)))));
batchRoutes.patch(
  '/:id',
  validate(z.object({ params: idParams, body: batchBody.partial() })),
  asyncHandler(async (req, res) => {
    await svc.updateBatch(req.auth!.userId, req.params.id, req.body);
    res.json(ok(await svc.batchDetails(req.auth!.userId, req.params.id)));
  }),
);

// ─── /api/listings ───────────────────────────────────────────────────────────

const draftBody = z.object({
  farm: objectId.optional(),
  product: objectId,
  price: z.coerce.number().min(1, 'Price must be at least ₹1').max(100000),
  unit: z.enum(UNITS),
  packSizeGrams: z.coerce.number().int().min(1).max(50000).optional(),
  minOrderQty: z.coerce.number().min(0.1).max(1000).optional(),
  packaging: z.string().trim().max(120).optional(),
  description: z.string().trim().max(600).optional(),
  images: z.array(imageRef).max(6).optional(),
  photoDevice,
});

const listingRoutes = Router();
listingRoutes.use(authenticate, authorize('farmer'));
listingRoutes.post(
  '/',
  validate(z.object({ body: draftBody })),
  asyncHandler(async (req, res) => {
    const id = await svc.createDraft(req.auth!.userId, req.body);
    res.status(201).json(ok({ id: String(id), ...(await svc.listingDetails(req.auth!.userId, String(id))) }));
  }),
);
listingRoutes.get('/:id', validate(z.object({ params: idParams })), asyncHandler(async (req, res) => void res.json(ok(await svc.listingDetails(req.auth!.userId, req.params.id)))));
for (const action of ['submit', 'publish', 'pause', 'archive', 'restore'] as const) {
  listingRoutes.post(
    `/:id/${action}`,
    idempotent,
    validate(z.object({ params: idParams })),
    asyncHandler(async (req, res) => {
      await svc.listingAction(req.auth!.userId, req.params.id, action);
      res.json(ok(await svc.listingDetails(req.auth!.userId, req.params.id)));
    }),
  );
}

export default listingRoutes;
