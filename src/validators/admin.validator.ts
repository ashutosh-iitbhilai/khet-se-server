import { z } from 'zod';
import { USER_ROLES } from '../models/User';
import { GROUP_STATUSES, ORDER_STATUSES, PAYMENT_STATUSES } from '../models/Order';
import { booleanQuery, dateInput, idParams, mobile, objectId, pagination } from './common';

const note = z.string().trim().max(500);

export const listUsersSchema = z.object({
  query: z.object({ role: z.enum(USER_ROLES).optional(), status: z.enum(['active', 'suspended']).optional(), q: z.string().trim().max(80).optional(), ...pagination }),
});

export const userIdSchema = z.object({ params: idParams });

/** An admin creates a customer or farmer account (for people who can't sign up themselves). */
export const createUserSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, 'Name is too short').max(80),
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(200),
    phone: mobile,
    // Admins are made only with `npm run admin:create`.
    role: z.enum(['customer', 'farmer', 'delivery']),
  }),
});

export const setStatusSchema = z.object({
  params: idParams,
  body: z.object({ status: z.enum(['active', 'suspended']), reason: note.min(3, 'Give a reason (it is kept in the audit trail)') }),
});

/** Approve a delivery partner (they then get delivery offers), or take the approval away. */
export const partnerApprovalSchema = z.object({
  params: idParams,
  body: z.object({ approved: z.boolean(), note: note.optional() }),
});

export const verificationQueueSchema = z.object({ query: z.object({ kind: z.enum(['profile', 'organic', 'closed', 'all']).default('all'), ...pagination }) });

export const decideVerificationSchema = z.object({
  params: idParams,
  body: z
    .object({
      profile: z.enum(['verified', 'info', 'rejected', 'suspended']).optional(),
      farm: z.object({ id: objectId, decision: z.enum(['verified', 'info', 'rejected']) }).optional(),
      organic: z.enum(['verified', 'rejected']).optional(),
      note: note.optional(),
    })
    .refine((b) => b.profile || b.organic || b.farm, 'Choose a decision'),
});

export const listOrdersSchema = z.object({
  query: z.object({
    status: z.enum(ORDER_STATUSES).optional(),
    paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
    paymentMethod: z.enum(['cod', 'online']).optional(),
    refunds: booleanQuery.optional(),
    q: z.string().trim().max(60).optional(),
    from: dateInput.optional(),
    to: dateInput.optional(),
    ...pagination,
  }),
});

export const orderIdSchema = z.object({ params: idParams });

export const cancelGroupSchema = z.object({
  params: z.object({ id: objectId, groupId: objectId }),
  body: z.object({ note: note.min(3, 'Give a reason; the customer and farmer see it') }),
});

export const recordRefundSchema = z.object({
  params: idParams,
  body: z.object({ amount: z.coerce.number().positive().max(1_000_000), reference: z.string().trim().max(100).optional(), note: note.optional() }),
});

export const listPaymentsSchema = z.object({
  query: z.object({ provider: z.enum(['cod', 'razorpay']).optional(), status: z.enum(['created', 'paid', 'failed', 'cancelled']).optional(), ...pagination }),
});

export const auditSchema = z.object({ query: z.object({ ...pagination }) });

export const GROUP_STATUS_VALUES = GROUP_STATUSES;

export const emailLogSchema = z.object({
  query: z.object({ status: z.enum(['sent', 'failed', 'logged']).optional(), q: z.string().trim().max(120).optional(), ...pagination }),
});

/** Days of history for the analytics page. */
export const analyticsSchema = z.object({
  query: z.object({ days: z.coerce.number().refine((d) => [7, 30, 90, 365].includes(d), 'Choose 7, 30, 90 or 365 days').default(90) }),
});
