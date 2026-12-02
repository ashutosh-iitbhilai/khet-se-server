import { Router } from 'express';
import * as ctrl from '../controllers/delivery.controller';
import { authenticate, authorize } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { asyncHandler } from '../utils/asyncHandler';
import {
  availableJobsSchema,
  deliverSchema,
  jobIdSchema,
  myJobsSchema,
  locationSchema,
  presenceSchema,
  updatePartnerProfileSchema,
} from '../validators/delivery.validator';

// Delivery partners (admins pass every role check and can deliver too).
const partnerOnly = [authenticate, authorize('delivery')];
const adminOnly = [authenticate, authorize('admin')];

/** Delivery partners: profile, going online with live location, offers, and their deliveries. */
export default Router()
  .get('/profile', ...partnerOnly, asyncHandler(ctrl.profile))
  .put('/profile', ...partnerOnly, validate(updatePartnerProfileSchema), asyncHandler(ctrl.updateProfile))
  .get('/overview', ...partnerOnly, asyncHandler(ctrl.overview))
  .put('/presence', ...partnerOnly, validate(presenceSchema), asyncHandler(ctrl.presence))
  .post('/location', ...partnerOnly, validate(locationSchema), asyncHandler(ctrl.location))
  .get('/offers', ...partnerOnly, asyncHandler(ctrl.offers))
  // Admins: every open delivery, to take one when no partner is around.
  .get('/jobs/available', ...adminOnly, validate(availableJobsSchema), asyncHandler(ctrl.available))
  .get('/jobs', ...partnerOnly, validate(myJobsSchema), asyncHandler(ctrl.mine))
  .post('/jobs/:id/accept', ...partnerOnly, validate(jobIdSchema), asyncHandler(ctrl.accept))
  .post('/jobs/:id/skip', ...partnerOnly, validate(jobIdSchema), asyncHandler(ctrl.skip))
  .post('/jobs/:id/release', ...partnerOnly, validate(jobIdSchema), asyncHandler(ctrl.release))
  .post('/jobs/:id/pickup', ...partnerOnly, validate(jobIdSchema), asyncHandler(ctrl.pickUp))
  .post('/jobs/:id/deliver', ...partnerOnly, validate(deliverSchema), asyncHandler(ctrl.deliver));
