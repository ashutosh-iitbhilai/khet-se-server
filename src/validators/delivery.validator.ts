import { z } from 'zod';
import { VEHICLES } from '../models/DeliveryPartner';
import { idParams, latitude, longitude, objectId, pagination } from './common';

export const updatePartnerProfileSchema = z.object({
  body: z
    .object({
      vehicle: z.enum(VEHICLES).optional(),
      // null clears the base (open deliveries are then listed by due date).
      base: z.object({ lng: longitude, lat: latitude, label: z.string().trim().max(120).optional() }).nullable().optional(),
    })
    .refine((b) => Object.keys(b).length > 0, 'Nothing to update'),
});

export const availableJobsSchema = z.object({ query: z.object({ ...pagination }) });

export const myJobsSchema = z.object({
  query: z.object({ view: z.enum(['active', 'completed']).default('active'), mine: z.enum(['true', 'false']).optional(), ...pagination }),
});

export const jobIdSchema = z.object({ params: idParams });

export const deliverSchema = z.object({
  params: idParams,
  body: z.object({ code: z.string().trim().regex(/^\d{4}$/, 'Enter the 4-digit code') }),
});

export const groupDeliverySchema = z.object({ params: z.object({ id: objectId, groupId: objectId }) });

const liveLocation = z.object({ lat: latitude, lng: longitude, accuracyM: z.coerce.number().min(0).max(100000).optional() });

/** Going online needs the phone's location; going offline doesn't. */
export const presenceSchema = z.object({
  body: z.object({ online: z.boolean(), location: liveLocation.optional() }),
});

export const locationSchema = z.object({ body: liveLocation });

/** A farmer delivering an order themself: their phone's location. */
export const groupLocationSchema = z.object({ params: z.object({ id: objectId, groupId: objectId }), body: liveLocation });
