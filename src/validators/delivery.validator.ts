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
