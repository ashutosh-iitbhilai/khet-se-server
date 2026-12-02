/**
 * Farmer onboarding & verification (Khet Se domain module).
 *
 * Wires the reusable engines (onboarding, verification, workflow, evidence) to Khet Se's
 * farmers, farms and certificates, and keeps the legacy summary fields on Farmer
 * (`profileStatus`, `organicCertification`) in sync so existing screens keep working.
 *
 * Marketplace rule (enforced in discovery and checkout): a farmer's produce is shown only when
 * the farmer is ACTIVE and the farm is ACTIVE. Organic badges need a VERIFIED certificate.
 */
import type { ClientSession, Types } from 'mongoose';
import { Farmer } from '../../models/Farmer';
import { Farm } from '../../models/Farm';
import { User } from '../../models/User';
import { ApiError } from '../../utils/ApiError';
import { withTransaction } from '../../utils/transaction';
import { invalidateRecommendations } from '../../config/cache';
import { logger } from '../../utils/logger';
import type { Actor } from '../../core/audit';
import { recordAudit } from '../../core/audit';
import { distanceM, fromPoint } from '../../core/geo';
import { transition, history } from '../../core/workflow';
import { validateStep, findStep, type Answers } from '../../core/forms';
import * as onboarding from '../../core/onboarding';
import * as verification from '../../core/verification';
import { DocumentRecord, resolveDocumentRef, summary as documentSummary, viewPath } from '../../core/evidence';
import { Certificate } from './certificate.model';
import {
  certificateWorkflow,
  farmVerificationWorkflow,
  farmerOnboardingForm,
  farmerOnboardingWorkflow,
  type CertificateState,
  type OnboardingState,
} from './definitions';

export const PROGRAM = 'farmer';
const SYSTEM: Actor = { role: 'system' };
/** A verified farm that moves further than this is checked again. */
export const RELOCATION_THRESHOLD_M = 200;

// ─── Legacy summary mirrors ──────────────────────────────────────────────────

const PROFILE_STATUS: Record<OnboardingState, 'unsubmitted' | 'pending' | 'verified' | 'rejected'> = {
  DRAFT: 'unsubmitted',
  WITHDRAWN: 'unsubmitted',
  SUBMITTED: 'pending',
  UNDER_REVIEW: 'pending',
  ACTION_REQUIRED: 'pending',
  APPROVED: 'verified',
  ACTIVE: 'verified',
  REJECTED: 'rejected',
  SUSPENDED: 'rejected',
};
const CERT_STATUS: Record<CertificateState, 'unsubmitted' | 'pending' | 'verified' | 'rejected'> = {
  NOT_SUBMITTED: 'unsubmitted',
  SUBMITTED: 'pending',
  UNDER_REVIEW: 'pending',
  ACTION_REQUIRED: 'pending',
  VERIFIED: 'verified',
  REJECTED: 'rejected',
  EXPIRED: 'rejected',
  REVOKED: 'rejected',
};
const DECIDED_CERT: CertificateState[] = ['VERIFIED', 'REJECTED', 'REVOKED', 'ACTION_REQUIRED'];

/** Re-derives the farmer's summary fields from the application and certificate. */
export async function syncFarmer(farmerId: Types.ObjectId | string, session?: ClientSession) {
  const [app, cert] = await Promise.all([
    onboarding.OnboardingApplication.findOne({ program: PROGRAM, 'subject.type': 'farmer', 'subject.id': farmerId }).session(session ?? null).lean(),
    Certificate.findOne({ farmer: farmerId, kind: 'organic' }).session(session ?? null).lean(),
  ]);
  const state = (app?.workflow.state ?? 'DRAFT') as OnboardingState;
  const set: Record<string, unknown> = {
    onboardingState: state,
    profileStatus: PROFILE_STATUS[state],
    profileReviewNote: ['ACTION_REQUIRED', 'REJECTED', 'SUSPENDED'].includes(state) ? app?.workflow.reason : undefined,
    profileReviewedAt: ['APPROVED', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'ACTION_REQUIRED'].includes(state) ? app?.workflow.updatedAt : undefined,
  };
  const cs = (cert?.workflow.state ?? 'NOT_SUBMITTED') as CertificateState;
  const lastDoc = cert?.documents[cert.documents.length - 1];
  set.organicCertification =
    !cert || cs === 'NOT_SUBMITTED'
      ? { status: 'unsubmitted' }
      : {
          status: CERT_STATUS[cs],
          certificateNumber: cert.number,
          issuer: cert.issuer,
          validUntil: cert.validUntil,
          documentUrl: lastDoc ? await docUrl(lastDoc, session) : undefined,
          reviewNote: ['REJECTED', 'REVOKED', 'ACTION_REQUIRED', 'EXPIRED'].includes(cs) ? (cert.workflow.reason ?? (cs === 'EXPIRED' ? 'Certificate has expired' : undefined)) : undefined,
          reviewedAt: DECIDED_CERT.includes(cs) ? cert.workflow.updatedAt : undefined,
        };
  await Farmer.updateOne({ _id: farmerId }, { $set: set }, { session });
}

async function docUrl(id: Types.ObjectId, session?: ClientSession) {
  const d = await DocumentRecord.findById(id).session(session ?? null).lean();
  if (!d) return undefined;
  return d.storage === 'external' ? d.url : viewPath(d._id);
}

/**
 * Activation: an APPROVED farmer with at least one VERIFIED farm becomes ACTIVE, and every
 * VERIFIED farm of an ACTIVE farmer becomes ACTIVE. Runs after every decision.
 */
export async function tryActivate(farmerId: Types.ObjectId | string, session?: ClientSession) {
  const app = await onboarding.OnboardingApplication.findOne({ program: PROGRAM, 'subject.type': 'farmer', 'subject.id': farmerId }).session(session ?? null);
  if (!app) return;
  const farms = await Farm.find({ farmer: farmerId, 'workflow.state': { $in: ['VERIFIED', 'ACTIVE'] } }, '_id workflow').session(session ?? null).lean();
  if (app.workflow.state === 'APPROVED' && farms.length > 0) {
    await onboarding.applyAction(app._id, 'activate', SYSTEM, { session });
    app.workflow.state = 'ACTIVE';
  }
  if (app.workflow.state === 'ACTIVE') {
    for (const f of farms.filter((x) => x.workflow?.state === 'VERIFIED')) {
      await transition({ def: farmVerificationWorkflow, model: Farm, entityType: 'farm', id: f._id, action: 'activate', actor: SYSTEM, session });
    }
  }
  await syncFarmer(farmerId, session);
}

// ─── Onboarding program ──────────────────────────────────────────────────────

const farmerIdOf = (app: onboarding.ApplicationDoc) => app.subject.id;

async function farmErrors(farmerId: Types.ObjectId) {
  const farms = await Farm.find({ farmer: farmerId }).lean();
  const usable = farms.filter((f) => f.workflow?.state !== 'REJECTED');
  if (!usable.length) return [{ field: 'farm', message: 'Add at least one farm' }];
  const errors: { field: string; message: string }[] = [];
  for (const f of usable) {
    if (!f.images?.length) errors.push({ field: 'farm', message: `Add at least one photo of ${f.name}` });
  }
  return errors;
}

/** Creates or updates the organic certificate from the certification answers and submits it. */
async function applyCertification(farmerId: Types.ObjectId, userId: Types.ObjectId, values: Answers, actor: Actor, session?: ClientSession) {
  const cert = await Certificate.findOne({ farmer: farmerId, kind: 'organic' }).session(session ?? null);
  if (!values.claimsOrganic) {
    if (cert && cert.workflow.state !== 'NOT_SUBMITTED') {
      await transition({ def: certificateWorkflow, model: Certificate, entityType: 'certificate', id: cert._id, action: 'withdraw', actor, session });
      await verification.syncCase({ type: 'certificate', id: cert._id }, userId, 'Organic certificate', 'NOT_SUBMITTED', session);
    }
    return;
  }
  const docId = await resolveDocumentRef(String(userId), 'certificate', String(values.document), session);
  const details = { number: values.certificateNumber, issuer: values.issuer, issuedOn: values.issuedOn, validUntil: values.validUntil };
  let c = cert;
  if (!c) {
    [c] = await Certificate.create([{ farmer: farmerId, user: userId, kind: 'organic', ...details, documents: [docId] }], { session });
  }
  const before = { number: c.number, issuer: c.issuer, issuedOn: c.issuedOn, validUntil: c.validUntil, document: String(c.documents[c.documents.length - 1] ?? '') };
  const after = { ...details, document: String(docId) };
  const changed = JSON.stringify(before) !== JSON.stringify(after) || c.workflow.state === 'NOT_SUBMITTED';
  if (!changed && c.workflow.state !== 'REJECTED' && c.workflow.state !== 'ACTION_REQUIRED' && c.workflow.state !== 'EXPIRED') return;
  const docs = [...c.documents.filter((d) => String(d) !== String(docId)), docId].slice(-5);
  await transition({
    def: certificateWorkflow,
    model: Certificate,
    entityType: 'certificate',
    id: c._id,
    action: 'submit',
    actor,
    set: { ...details, documents: docs },
    session,
  });
  await recordAudit({ actor, action: 'certificate.details', entity: { type: 'certificate', id: c._id }, before, after }, session);
  await verification.openCase({ type: 'certificate', id: c._id }, userId, 'Organic certificate', session);
}

onboarding.registerProgram({
  id: PROGRAM,
  referencePrefix: 'KSF',
  form: farmerOnboardingForm,
  workflow: farmerOnboardingWorkflow,
  editableStates: ['DRAFT', 'ACTION_REQUIRED', 'REJECTED', 'WITHDRAWN'],
  async checkStep(app, stepId) {
    if (stepId === 'farm') return farmErrors(farmerIdOf(app));
    return [];
  },
  async onStepSaved(app, stepId, values, session) {
    if (stepId !== 'personal') return;
    // Public profile fields are mirrored onto the farmer; identity details stay in the application.
    const set: Record<string, unknown> = {};
    for (const k of ['bio', 'experienceYears', 'languages', 'practices'] as const) if (values[k] !== undefined) set[k] = values[k];
    if (Object.keys(set).length) await Farmer.updateOne({ _id: farmerIdOf(app) }, { $set: set }, { session });
  },
  async onSubmitted(app, actor, session) {
    const farmerId = farmerIdOf(app);
    const personal = app.steps.get('personal')?.values ?? {};
    if (personal.idDocument) {
      const docId = await resolveDocumentRef(String(app.user), 'identity', String(personal.idDocument), session);
      app.steps.get('personal')!.values.idDocument = String(docId);
      await onboarding.OnboardingApplication.updateOne({ _id: app._id }, { $set: { 'steps.personal.values.idDocument': String(docId) } }, { session });
    }
    await applyCertification(farmerId, app.user, app.steps.get('certification')?.values ?? {}, actor, session);
    // Farms sent back for changes go to review again with the application.
    const farms = await Farm.find({ farmer: farmerId }).session(session ?? null);
    for (const f of farms) {
      if (['ACTION_REQUIRED', 'REJECTED'].includes(f.workflow?.state)) {
        await transition({ def: farmVerificationWorkflow, model: Farm, entityType: 'farm', id: f._id, action: 'resubmit', actor, session });
        f.workflow.state = 'PENDING';
      }
      if (f.workflow?.state === 'PENDING') await verification.openCase({ type: 'farm', id: f._id }, app.user, `Farm: ${f.name}`, session);
    }
  },
  async afterTransition(app, session) {
    const name = (await User.findById(app.user, 'name').session(session ?? null).lean())?.name ?? 'Farmer';
    await verification.syncCase({ type: 'onboardingApplication', id: app._id }, app.user, `Farmer application ${app.reference} · ${name}`, app.workflow.state, session);
    await syncFarmer(farmerIdOf(app), session);
  },
});

// ─── Verification subjects ───────────────────────────────────────────────────

const afterFarmerDecision = async (farmerId: Types.ObjectId, session?: ClientSession) => {
  await tryActivate(farmerId, session);
  void invalidateRecommendations();
};

verification.registerSubject({
  type: 'onboardingApplication',
  label: 'Farmer application',
  workflow: farmerOnboardingWorkflow,
  model: onboarding.OnboardingApplication,
  async describe(id) {
    const app = await onboarding.OnboardingApplication.findById(id).lean();
    if (!app) throw ApiError.notFound('Application not found');
    const [user, farms, cert] = await Promise.all([
      User.findById(app.user, 'name phone email createdAt').lean(),
      Farm.find({ farmer: app.subject.id }).lean(),
      Certificate.findOne({ farmer: app.subject.id }).lean(),
    ]);
    const steps = Object.fromEntries([...Object.entries(app.steps ?? {})].map(([k, v]) => [k, (v as { values: Answers }).values]));
    return {
      reference: app.reference,
      submittedAt: app.submittedAt,
      submissions: app.submissions,
      applicant: user,
      answers: steps,
      identityDocument: steps.personal?.idDocument ? await documentSummary([String(steps.personal.idDocument)]) : [],
      farms: farms.map((f) => ({ id: String(f._id), name: f.name, state: f.workflow?.state, village: f.address?.village, district: f.address?.district })),
      certificate: cert ? { id: String(cert._id), state: cert.workflow.state, number: cert.number, issuer: cert.issuer } : null,
    };
  },
  async afterDecision(id, _action, _actor, session) {
    const app = await onboarding.OnboardingApplication.findById(id).session(session ?? null);
    if (!app) return;
    await afterFarmerDecision(app.subject.id, session);
  },
});

verification.registerSubject({
  type: 'farm',
  label: 'Farm',
  workflow: farmVerificationWorkflow,
  model: Farm,
  async describe(id) {
    const f = await Farm.findById(id).lean();
    if (!f) throw ApiError.notFound('Farm not found');
    const farmer = await Farmer.findById(f.farmer, 'user onboardingState').populate<{ user: { name: string; phone?: string } }>('user', 'name phone').lean();
    const [lng, lat] = f.location.coordinates;
    return {
      name: f.name,
      description: f.description,
      address: f.address,
      city: f.city,
      location: { lng, lat },
      mapUrl: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}`,
      areaAcres: f.areaAcres,
      deliveryRadiusKm: f.deliveryRadiusKm,
      images: f.images,
      farmer: farmer ? { id: String(farmer._id), name: farmer.user?.name, phone: farmer.user?.phone, state: farmer.onboardingState } : null,
    };
  },
  async afterDecision(id, _action, _actor, session) {
    const f = await Farm.findById(id, 'farmer').session(session ?? null).lean();
    if (f) await afterFarmerDecision(f.farmer, session);
  },
});

verification.registerSubject({
  type: 'certificate',
  label: 'Organic certificate',
  workflow: certificateWorkflow,
  model: Certificate,
  async describe(id) {
    const c = await Certificate.findById(id).lean();
    if (!c) throw ApiError.notFound('Certificate not found');
    const farmer = await Farmer.findById(c.farmer).populate<{ user: { name: string } }>('user', 'name').lean();
    return {
      kind: c.kind,
      number: c.number,
      issuer: c.issuer,
      issuedOn: c.issuedOn,
      validUntil: c.validUntil,
      documents: await documentSummary(c.documents.map(String)),
      farmer: farmer ? { id: String(farmer._id), name: farmer.user?.name } : null,
    };
  },
  guard(doc, action) {
    const validUntil = doc.validUntil as Date | undefined;
    // Certificates from the older profile form may have no date; the reviewer checks the document.
    if (action === 'approve' && validUntil && new Date(validUntil) <= new Date()) {
      throw new ApiError(409, 'CERTIFICATE_EXPIRED', 'This certificate is past its validity date and cannot be verified');
    }
  },
  async afterDecision(id, _action, _actor, session) {
    const c = await Certificate.findById(id, 'farmer').session(session ?? null).lean();
    if (c) await afterFarmerDecision(c.farmer, session);
  },
});

// ─── Farmer-facing service ───────────────────────────────────────────────────

async function farmerFor(userId: string) {
  const farmer = await Farmer.findOne({ user: userId });
  if (!farmer) throw ApiError.notFound('Farmer profile not found');
  return farmer;
}

/** Creates the draft application for a farmer. Called at registration; idempotent. */
export async function ensureApplicationForFarmer(farmer: { _id: Types.ObjectId; user: Types.ObjectId }, session?: ClientSession) {
  return onboarding.ensureApplication(PROGRAM, farmer.user, { type: 'farmer', id: farmer._id }, session);
}

const NEXT_STEP: Record<OnboardingState, string> = {
  DRAFT: 'Complete each step and submit your application.',
  SUBMITTED: 'Your application is waiting for review. We usually reply within 2 working days.',
  UNDER_REVIEW: 'A reviewer is checking your application.',
  ACTION_REQUIRED: 'Reviewers need more information. Read their note, update your application and submit again.',
  APPROVED: 'Approved. Your farm will go live as soon as it is verified.',
  ACTIVE: 'You are live. Customers near your farm can see your produce.',
  REJECTED: 'Your application was not approved. Read the reason, correct it and submit again.',
  SUSPENDED: 'Your account is suspended. Contact support to resolve it.',
  WITHDRAWN: 'You withdrew your application. Submit it again when you are ready.',
};

export async function myApplication(userId: string) {
  const farmer = await farmerFor(userId);
  const app = await ensureApplicationForFarmer(farmer);
  const [view, farms, cert] = await Promise.all([
    onboarding.describe(app, 'farmer'),
    Farm.find({ farmer: farmer._id }).sort({ createdAt: 1 }).lean(),
    Certificate.findOne({ farmer: farmer._id }).lean(),
  ]);
  return {
    application: view,
    nextStep: NEXT_STEP[view.state as OnboardingState],
    farms: farms.map((f) => ({ id: String(f._id), name: f.name, state: f.workflow?.state ?? 'PENDING', reason: f.workflow?.reason })),
    certificate: cert ? { id: String(cert._id), state: cert.workflow.state, reason: cert.workflow.reason, validUntil: cert.validUntil } : { state: 'NOT_SUBMITTED' },
    history: await history('onboardingApplication', app._id),
    form: farmerOnboardingForm,
  };
}

async function ownedApplication(userId: string, appId: string) {
  const farmer = await farmerFor(userId);
  const app = await onboarding.OnboardingApplication.findOne({ _id: appId, 'subject.id': farmer._id, program: PROGRAM });
  if (!app) throw ApiError.notFound('Application not found');
  return app;
}

export async function saveStep(userId: string, appId: string, stepId: string, values: Answers, mode: 'draft' | 'complete') {
  const app = await ownedApplication(userId, appId);
  await onboarding.saveStep(app, stepId, values, mode);
  return myApplication(userId);
}

export async function submitApplication(userId: string, appId: string, expectedVersion?: number) {
  const app = await ownedApplication(userId, appId);
  await onboarding.submit(app, { id: userId, role: 'farmer' }, expectedVersion);
  return myApplication(userId);
}

export async function withdrawApplication(userId: string, appId: string, expectedVersion?: number) {
  const app = await ownedApplication(userId, appId);
  await onboarding.applyAction(app._id, 'withdraw', { id: userId, role: 'farmer' }, { expectedVersion });
  return myApplication(userId);
}

/**
 * Certificate changes outside the wizard (an active farmer renewing or removing a certificate).
 * Uses the same form rules as the wizard's certification step.
 */
export async function saveCertificate(userId: string, values: Answers) {
  const farmer = await farmerFor(userId);
  const step = findStep(farmerOnboardingForm, 'certification')!;
  const r = validateStep(step, values, 'complete');
  if (!r.ok) throw ApiError.badRequest('Please check the highlighted fields', r.errors);
  await withTransaction(async (session) => {
    await applyCertification(farmer._id, farmer.user, r.values, { id: userId, role: 'farmer' }, session);
    await syncFarmer(farmer._id, session);
  });
  void invalidateRecommendations();
  return myApplication(userId);
}

/**
 * Compatibility path for the existing profile form (`PUT /farmers/profile` with
 * `organicCertification`). Number / issuer / link / validity map onto the certificate workflow;
 * an empty number removes the certificate.
 */
export async function legacyCertificate(userId: string, input: { certificateNumber?: string; issuer?: string; documentUrl?: string; validUntil?: Date } | null) {
  const farmer = await farmerFor(userId);
  const actor: Actor = { id: userId, role: 'farmer' };
  await withTransaction(async (session) => {
    if (!input || !input.certificateNumber) {
      await applyCertification(farmer._id, farmer.user, { claimsOrganic: false }, actor, session);
    } else {
      const existing = await Certificate.findOne({ farmer: farmer._id }).session(session ?? null);
      const document = input.documentUrl ?? (existing?.documents.length ? String(existing.documents[existing.documents.length - 1]) : undefined);
      if (!document) {
        // Legacy form allowed a certificate without a document: keep it as a submission without evidence.
        let c = existing;
        if (!c) [c] = await Certificate.create([{ farmer: farmer._id, user: farmer.user, kind: 'organic' }], { session });
        await transition({ def: certificateWorkflow, model: Certificate, entityType: 'certificate', id: c._id, action: 'submit', actor, set: { number: input.certificateNumber, issuer: input.issuer, validUntil: input.validUntil }, session });
        await verification.openCase({ type: 'certificate', id: c._id }, farmer.user, 'Organic certificate', session);
      } else {
        await applyCertification(
          farmer._id,
          farmer.user,
          { claimsOrganic: true, certificateNumber: input.certificateNumber, issuer: input.issuer, validUntil: input.validUntil, issuedOn: existing?.issuedOn, document },
          actor,
          session,
        );
      }
    }
    await syncFarmer(farmer._id, session);
  });
}

// ─── Farm hooks ──────────────────────────────────────────────────────────────

/** A new farm by a farmer whose application is already submitted or approved goes straight to review. */
export async function onFarmCreated(farmId: Types.ObjectId) {
  const farm = await Farm.findById(farmId).lean();
  if (!farm) return;
  const farmer = await Farmer.findById(farm.farmer, 'user onboardingState').lean();
  if (!farmer) return;
  if (['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'ACTIVE'].includes(farmer.onboardingState)) {
    await verification.openCase({ type: 'farm', id: farm._id }, farmer.user, `Farm: ${farm.name}`);
  }
}

/** A verified farm that moved more than the threshold is verified again. */
export async function onFarmMoved(farmId: Types.ObjectId, before: { coordinates: [number, number] }, after: { coordinates: [number, number] }) {
  const moved = distanceM(fromPoint(before), fromPoint(after));
  if (moved <= RELOCATION_THRESHOLD_M) return;
  const farm = await Farm.findById(farmId).lean();
  if (!farm || !['VERIFIED', 'ACTIVE'].includes(farm.workflow?.state)) return;
  const farmer = await Farmer.findById(farm.farmer, 'user').lean();
  await withTransaction(async (session) => {
    await transition({
      def: farmVerificationWorkflow,
      model: Farm,
      entityType: 'farm',
      id: farm._id,
      action: 'relocate',
      actor: SYSTEM,
      reason: `Location moved ${Math.round(moved)} m`,
      meta: { from: before.coordinates, to: after.coordinates },
      session,
    });
    await verification.openCase({ type: 'farm', id: farm._id }, farmer!.user, `Farm: ${farm.name} (moved)`, session);
  });
  void invalidateRecommendations();
}

/** Farmer sends a farm back for review after "action required" / rejection. */
export async function resubmitFarm(userId: string, farmId: string) {
  const farmer = await farmerFor(userId);
  const farm = await Farm.findOne({ _id: farmId, farmer: farmer._id });
  if (!farm) throw ApiError.notFound('Farm not found');
  await withTransaction(async (session) => {
    await transition({ def: farmVerificationWorkflow, model: Farm, entityType: 'farm', id: farm._id, action: 'resubmit', actor: { id: userId, role: 'farmer' }, session });
    await verification.openCase({ type: 'farm', id: farm._id }, farmer.user, `Farm: ${farm.name}`, session);
  });
  return myApplication(userId);
}

// ─── Admin compatibility (existing verification page) ────────────────────────

export type ProfileDecision = 'verified' | 'info' | 'rejected' | 'suspended';
export type ReviewDecision = 'verified' | 'info' | 'rejected';
type LegacyDecision = { profile?: ProfileDecision; farm?: { id: string; decision: ReviewDecision }; organic?: 'verified' | 'rejected'; note?: string };
/** What a decision actually changed, for the audit trail. */
export type AppliedDecision = { what: 'profile' | 'farm' | 'organic'; action: string; label?: string };

/**
 * The admin verification screen's decisions, run through the onboarding, farm and certificate
 * workflows (history, concurrency, activation). Each decision does one clear thing:
 *   profile verified  → approve the application (reopening a rejected one or reinstating a
 *                       suspended farmer first) and approve farms waiting for review;
 *   profile info      → ask the farmer for more information (application waiting for review);
 *   profile rejected  → reject an application waiting for review (never a live farmer);
 *   profile suspended → take a verified farmer off the marketplace;
 *   farm …            → verify, ask about or reject one farm, leaving the farmer as they are;
 *   organic …         → verify (reopening a rejected or revoked certificate) or reject / revoke.
 * A decision that would change nothing is refused, so the audit trail only records real changes.
 */
export async function legacyDecision(adminId: string, farmerId: string, input: LegacyDecision): Promise<{ id: string; profileStatus: string; organicStatus: string; onboardingState: string; applied: AppliedDecision[] }> {
  const actor = { id: adminId, role: 'admin' };
  const farmer = await Farmer.findById(farmerId);
  if (!farmer) throw ApiError.notFound('Farmer not found');
  const note = input.note?.trim() || undefined;
  const applied: AppliedDecision[] = [];

  await withTransaction(async (session) => {
    applied.length = 0; // a retried transaction starts again
    if (input.profile) {
      const app = await ensureApplicationForFarmer(farmer, session);
      const subject = { type: 'onboardingApplication', id: app._id };
      const state = app.workflow.state as OnboardingState;
      const act = async (action: string, reason = note) => {
        await verification.decideSubject(subject, farmer.user, { action, reason }, actor, session);
        applied.push({ what: 'profile', action });
      };
      const waiting = ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'].includes(state);
      if (state === 'DRAFT' || state === 'WITHDRAWN') throw ApiError.conflict('This farmer has not submitted an application yet');
      if (input.profile === 'verified') {
        if (state === 'REJECTED') {
          await act('reopen', note ?? 'Reopened by admin');
          await act('approve');
        } else if (state === 'SUSPENDED') await act('reinstate', note ?? 'Reinstated by admin');
        else if (waiting) await act('approve');
        // Farms the farmer sent for review (not those waiting on the farmer's answer).
        const farms = await Farm.find({ farmer: farmer._id, 'workflow.state': { $in: ['PENDING', 'UNDER_REVIEW'] } }).session(session ?? null);
        for (const f of farms) {
          await verification.decideSubject({ type: 'farm', id: f._id }, farmer.user, { action: 'approve', reason: note }, actor, session);
          applied.push({ what: 'farm', action: 'approve', label: f.name });
        }
      } else if (input.profile === 'info') {
        if (!['SUBMITTED', 'UNDER_REVIEW'].includes(state)) throw ApiError.conflict('You can ask for more information only while the application is waiting for review');
        await act('request_info');
      } else if (input.profile === 'rejected') {
        if (!waiting) throw ApiError.conflict(['APPROVED', 'ACTIVE'].includes(state) ? 'This farmer is already verified. Use “Suspend farmer” to take them off the marketplace.' : 'This application is not waiting for review');
        await act('reject');
      } else {
        if (!['APPROVED', 'ACTIVE'].includes(state)) throw ApiError.conflict('Only a verified farmer can be suspended');
        await act('suspend');
      }
    }
    if (input.farm) {
      const farm = await Farm.findOne({ _id: input.farm.id, farmer: farmer._id }).session(session ?? null);
      if (!farm) throw ApiError.notFound('Farm not found');
      const action = { verified: 'approve', info: 'request_info', rejected: 'reject' }[input.farm.decision];
      await verification.decideSubject({ type: 'farm', id: farm._id }, farmer.user, { action, reason: note }, actor, session);
      applied.push({ what: 'farm', action, label: farm.name });
    }
    if (input.organic) {
      const cert = await Certificate.findOne({ farmer: farmer._id }).session(session ?? null);
      if (!cert || cert.workflow.state === 'NOT_SUBMITTED') throw ApiError.conflict('This farmer has not submitted an organic certificate');
      const subject = { type: 'certificate', id: cert._id };
      const act = async (action: string, reason = note) => {
        await verification.decideSubject(subject, farmer.user, { action, reason }, actor, session);
        applied.push({ what: 'organic', action });
      };
      const s = cert.workflow.state;
      if (input.organic === 'verified') {
        if (s === 'REJECTED' || s === 'REVOKED') {
          await act('reopen', note ?? 'Reopened by admin');
          await act('approve');
        } else if (s === 'EXPIRED') throw new ApiError(409, 'CERTIFICATE_EXPIRED', 'This certificate has expired. The farmer must submit a current one.');
        else if (s !== 'VERIFIED') await act('approve');
      } else {
        if (s === 'VERIFIED') await act('revoke');
        else if (['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'].includes(s)) await act('reject');
      }
    }
    if (!applied.length) throw new ApiError(409, 'NOTHING_TO_CHANGE', 'Nothing to change: it is already in that state.');
    await tryActivate(farmer._id, session);
  });
  void invalidateRecommendations();
  const fresh = await Farmer.findById(farmerId).lean();
  return { id: String(farmerId), profileStatus: fresh!.profileStatus, organicStatus: fresh!.organicCertification.status, onboardingState: fresh!.onboardingState, applied };
}

const EARTH_RADIUS_M = 6_378_100;

/**
 * Signs that two accounts may be the same person or a copied application, for the reviewer:
 * another farmer's farm within 100 m, or another farmer with the same ID type and last 4 digits.
 * Warnings only: neighbouring farms and matching last digits can be genuine.
 */
export async function duplicateWarnings(farmerId: Types.ObjectId, personal: Answers): Promise<string[]> {
  const warnings: string[] = [];
  const farms = await Farm.find({ farmer: farmerId, location: { $exists: true } }, 'name location photoChecks').lean();
  for (const f of farms) {
    for (const c of f.photoChecks ?? []) {
      if (c.status === 'away') warnings.push(`A photo of “${f.name}” was taken ${c.distanceM && c.distanceM >= 1000 ? `${(c.distanceM / 1000).toFixed(1)} km` : `${c.distanceM} m`} from the pinned farm location${c.source === 'device' ? ' (phone location)' : ''}. Check the location is right.`);
    }
    const near = await Farm.find(
      { farmer: { $ne: farmerId }, location: { $geoWithin: { $centerSphere: [f.location.coordinates, 100 / EARTH_RADIUS_M] } } },
      'name farmer location',
    )
      .populate<{ farmer: { user: { name: string } } }>({ path: 'farmer', select: 'user', populate: { path: 'user', select: 'name' } })
      .limit(3)
      .lean();
    for (const n of near) {
      const m = Math.round(distanceM(fromPoint(f.location), fromPoint(n.location)));
      warnings.push(`Farm “${f.name}” is ${m} m from “${n.name}” of another farmer (${n.farmer?.user?.name ?? 'unknown'}). Check it is not the same land.`);
    }
  }
  if (personal.idType && personal.idLast4) {
    const same = await onboarding.OnboardingApplication.find(
      { program: PROGRAM, 'subject.id': { $ne: farmerId }, 'steps.personal.values.idType': personal.idType, 'steps.personal.values.idLast4': new RegExp(`^${String(personal.idLast4)}$`, 'i') },
      'user',
    )
      .populate<{ user: { name: string } }>('user', 'name')
      .limit(3)
      .lean();
    for (const a of same) warnings.push(`Same ID type and last 4 characters as another farmer (${a.user?.name ?? 'unknown'}). Compare the ID documents.`);
  }
  return warnings;
}

/** What a reviewer needs to see for each farmer: application answers, ID document, farm photos. */
export async function reviewDetails(farmerIds: Types.ObjectId[]) {
  const apps = await onboarding.OnboardingApplication.find({ program: PROGRAM, 'subject.type': 'farmer', 'subject.id': { $in: farmerIds } }).lean();
  const out = new Map<string, { reference?: string; submittedAt?: Date; personal: Answers; identityDocument: Awaited<ReturnType<typeof documentSummary>> }>();
  for (const app of apps) {
    const personal = ((app.steps as Record<string, { values?: Answers }> | undefined)?.personal?.values ?? {}) as Answers;
    out.set(String(app.subject.id), {
      reference: app.reference,
      submittedAt: app.submittedAt,
      personal,
      identityDocument: personal.idDocument ? await documentSummary([String(personal.idDocument)]) : [],
    });
  }
  return out;
}

// ─── Jobs ────────────────────────────────────────────────────────────────────

/** Marks verified certificates past their validity date as EXPIRED (organic badges drop). */
export async function expireCertificates(now = new Date()) {
  const due = await Certificate.find({ 'workflow.state': 'VERIFIED', validUntil: { $lte: now } }, '_id farmer').limit(500).lean();
  for (const c of due) {
    try {
      await withTransaction(async (session) => {
        await transition({ def: certificateWorkflow, model: Certificate, entityType: 'certificate', id: c._id, action: 'expire', actor: SYSTEM, reason: 'Validity date passed', session });
        await syncFarmer(c.farmer, session);
      });
    } catch (err) {
      logger.warn(`certificate ${c._id} not expired: ${(err as Error).message}`);
    }
  }
  if (due.length) void invalidateRecommendations();
  return due.length;
}
