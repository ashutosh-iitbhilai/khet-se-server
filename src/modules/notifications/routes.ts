import { Router } from 'express';
import { z } from 'zod';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { objectId } from '../../validators/common';
import * as svc from './service';

const ok = (data: unknown) => ({ success: true, data });

const listSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    unread: z.enum(['true', 'false']).optional(),
  }),
});

/** /api/notifications — every signed-in user's own inbox. */
const notificationRoutes = Router();
notificationRoutes.use(authenticate);
notificationRoutes.get(
  '/',
  validate(listSchema),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof listSchema>['query'];
    const r = await svc.inbox(req.auth!.userId, q.page, q.limit, q.unread === 'true');
    res.json({ success: true, data: r.items, meta: r.meta });
  }),
);
notificationRoutes.get('/unread-count', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(ok({ unread: await svc.unreadCount(req.auth!.userId) }));
}));
notificationRoutes.post('/read-all', asyncHandler(async (req, res) => void res.json(ok(await svc.markAllRead(req.auth!.userId)))));
notificationRoutes.post(
  '/:id/read',
  validate(z.object({ params: z.object({ id: objectId }) })),
  asyncHandler(async (req, res) => void res.json(ok(await svc.markRead(req.auth!.userId, req.params.id)))),
);
// Admin: is SMS / email going out?
notificationRoutes.get('/outbox', authorize('admin'), asyncHandler(async (_req, res) => void res.json(ok(await svc.outboxHealth()))));

export default notificationRoutes;
