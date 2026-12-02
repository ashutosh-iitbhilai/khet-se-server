import { Router } from 'express';
import { limiter } from '../middleware/rateLimit';
import { z } from 'zod';
import * as ctrl from '../controllers/misc.controller';
import { asyncHandler } from '../utils/asyncHandler';
import { validate } from '../middleware/validate';
import { authenticate, authorize } from '../middleware/auth';
import { geoReverseSchema, geoSearchSchema } from '../validators/geo.validator';
import { updateMeSchema } from '../validators/user.validator';
import { latitude, longitude, objectId } from '../validators/common';

// Geocoding hits a shared public service — keep per-client volume low.
const geoLimiter = limiter({ windowMs: 60 * 1000, limit: 30, message: 'Too many location searches. Wait a moment.' });

export const geoRoutes = Router()
  .get('/search', geoLimiter, validate(geoSearchSchema), asyncHandler(ctrl.geoSearch))
  .get('/reverse', geoLimiter, validate(geoReverseSchema), asyncHandler(ctrl.geoReverse));

const signSchema = z.object({ body: z.object({ kind: z.enum(['farm', 'product', 'certificate']) }) });
const photoCheckSchema = z.object({
  body: z.object({
    url: z.string().trim().url().max(500),
    farm: objectId.optional(),
    // The phone's location when the photo was taken in the app (optional).
    lat: latitude.optional(),
    lng: longitude.optional(),
    accuracyM: z.coerce.number().min(0).max(100000).optional(),
  }),
});

export const uploadRoutes = Router()
  .get('/config', asyncHandler(ctrl.uploadConfig))
  .post('/sign', authenticate, authorize('farmer', 'admin'), validate(signSchema), asyncHandler(ctrl.signUpload))
  // Where a just-uploaded farm or produce photo was taken, and whether that is at the farm.
  .post('/photo-check', authenticate, authorize('farmer', 'admin'), validate(photoCheckSchema), asyncHandler(ctrl.photoCheck));

export const userRoutes = Router()
  .patch('/me', authenticate, validate(updateMeSchema), asyncHandler(ctrl.updateMe))
  // A customer turns this account into a farmer account.
  .post('/me/start-selling', authenticate, authorize('customer'), asyncHandler(ctrl.startSelling));
