import { Router } from 'express';
import { z } from 'zod';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { asyncHandler } from '../../utils/asyncHandler';
import { objectId } from '../../validators/common';
import { idempotent } from '../../core/idempotency';
import * as verification from '../../core/verification';
import * as evidence from '../../core/evidence';
import * as svc from './service';

const ok = (data: unknown) => ({ success: true, data });

// ─── /api/onboarding (farmer) ────────────────────────────────────────────────

const appParams = z.object({ id: objectId });
const stepSchema = z.object({
  params: z.object({ id: objectId, step: z.enum(['personal', 'farm', 'certification']) }),
  query: z.object({ mode: z.enum(['draft', 'complete']).default('complete') }),
  body: z.record(z.unknown()).default({}),
});
const versionBody = z.object({ params: appParams, body: z.object({ expectedVersion: z.number().int().min(0).optional() }).default({}) });

const onboardingRoutes = Router();
onboardingRoutes.use(authenticate, authorize('farmer'));
// POST creates the draft if missing; both return the farmer's application.
onboardingRoutes.post('/', asyncHandler(async (req, res) => void res.json(ok(await svc.myApplication(req.auth!.userId)))));
onboardingRoutes.get('/me', asyncHandler(async (req, res) => void res.json(ok(await svc.myApplication(req.auth!.userId)))));
onboardingRoutes.patch(
  '/:id/steps/:step',
  validate(stepSchema),
  asyncHandler(async (req, res) => {
    const mode = (req.query.mode as 'draft' | 'complete') ?? 'complete';
    res.json(ok(await svc.saveStep(req.auth!.userId, req.params.id, req.params.step, req.body, mode)));
  }),
);
onboardingRoutes.post('/:id/submit', idempotent, validate(versionBody), asyncHandler(async (req, res) => void res.json(ok(await svc.submitApplication(req.auth!.userId, req.params.id, req.body.expectedVersion)))));
onboardingRoutes.post('/:id/withdraw', idempotent, validate(versionBody), asyncHandler(async (req, res) => void res.json(ok(await svc.withdrawApplication(req.auth!.userId, req.params.id, req.body.expectedVersion)))));
onboardingRoutes.post('/farms/:id/resubmit', idempotent, validate(z.object({ params: appParams })), asyncHandler(async (req, res) => void res.json(ok(await svc.resubmitFarm(req.auth!.userId, req.params.id)))));

// ─── /api/certificates (farmer) ──────────────────────────────────────────────

export const certificateRoutes = Router();
certificateRoutes.use(authenticate, authorize('farmer'));
certificateRoutes.put('/organic', idempotent, validate(z.object({ body: z.record(z.unknown()) })), asyncHandler(async (req, res) => void res.json(ok(await svc.saveCertificate(req.auth!.userId, req.body)))));
certificateRoutes.delete('/organic', asyncHandler(async (req, res) => void res.json(ok(await svc.saveCertificate(req.auth!.userId, { claimsOrganic: false })))));

// ─── /api/verification (reviewers) ───────────────────────────────────────────

const listSchema = z.object({
  query: z.object({
    status: z.enum(['OPEN', 'CLOSED']).default('OPEN'),
    type: z.enum(['onboardingApplication', 'farm', 'certificate', 'batch']).optional(),
    mine: z.coerce.boolean().optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
});
const decisionSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({
    action: z.string().regex(/^[a-z_]{3,30}$/),
    reason: z.string().trim().max(1000).optional(),
    expectedVersion: z.number().int().min(0).optional(),
  }),
});
const actorOf = (req: { auth?: { userId: string; role: string } }) => ({ id: req.auth!.userId, role: req.auth!.role });

export const verificationRoutes = Router();
verificationRoutes.use(authenticate, authorize('admin'));
verificationRoutes.get(
  '/cases',
  validate(listSchema),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof listSchema>['query'];
    const r = await verification.listCases({ status: q.status, type: q.type, assignee: q.mine ? req.auth!.userId : undefined, page: q.page, limit: q.limit });
    res.json({ success: true, data: r.items, meta: r.meta });
  }),
);
verificationRoutes.get('/cases/:id', validate(z.object({ params: appParams })), asyncHandler(async (req, res) => void res.json(ok(await verification.getCase(req.params.id, req.auth!.role)))));
verificationRoutes.post(
  '/cases/:id/assign',
  validate(z.object({ params: appParams, body: z.object({ force: z.boolean().optional() }).default({}) })),
  asyncHandler(async (req, res) => {
    await verification.assign(req.params.id, actorOf(req), req.body.force);
    res.json(ok(await verification.getCase(req.params.id, req.auth!.role)));
  }),
);
verificationRoutes.post(
  '/cases/:id/decision',
  idempotent,
  validate(decisionSchema),
  asyncHandler(async (req, res) => {
    await verification.decide(req.params.id, req.body, actorOf(req));
    res.json(ok(await verification.getCase(req.params.id, req.auth!.role)));
  }),
);

// ─── /api/documents ──────────────────────────────────────────────────────────

const kind = z.enum(evidence.DOCUMENT_KINDS);
const registerSchema = z.object({
  body: z.union([
    z.object({
      kind,
      upload: z.object({ public_id: z.string().max(300), version: z.coerce.number(), signature: z.string().max(100), format: z.string().max(10), bytes: z.coerce.number().int().min(1), etag: z.string().max(64).optional(), type: z.string().optional() }),
      supersedes: objectId.optional(),
    }),
    z.object({ kind, url: z.string().trim().url().max(1000), supersedes: objectId.optional() }),
  ]),
});

export const documentRoutes = Router();
documentRoutes.use(authenticate);
documentRoutes.get('/config', (_req, res) => void res.json(ok({ enabled: evidence.storageEnabled(), maxBytes: evidence.MAX_DOCUMENT_BYTES, formats: ['jpg', 'jpeg', 'png', 'webp', 'pdf'] })));
documentRoutes.post('/sign', validate(z.object({ body: z.object({ kind }) })), (req, res, next) => {
  try {
    res.json(ok(evidence.uploadConfig(req.body.kind, req.auth!.userId)));
  } catch (err) {
    next(err);
  }
});
documentRoutes.post(
  '/',
  validate(registerSchema),
  asyncHandler(async (req, res) => {
    const doc = await evidence.registerDocument(req.auth!.userId, req.body);
    res.status(201).json(ok({ id: String(doc._id), kind: doc.kind, storage: doc.storage, format: doc.format, bytes: doc.bytes }));
  }),
);
// Opening a document: a fresh short-lived link, after checking the viewer may see it.
documentRoutes.get('/:id/view', validate(z.object({ params: appParams })), asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.redirect(302, await evidence.readUrl(req.params.id, req.auth!));
}));
documentRoutes.get('/:id/url', validate(z.object({ params: appParams })), asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(ok({ url: await evidence.readUrl(req.params.id, req.auth!) }));
}));

export default onboardingRoutes;
