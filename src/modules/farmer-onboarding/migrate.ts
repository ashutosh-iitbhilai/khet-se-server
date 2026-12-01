/**
 * One-time, idempotent migration of farmers created before the onboarding workflows existed
 * (and of farmers inserted directly by seed scripts).
 *
 *   legacy profile verified   → application ACTIVE, farms ACTIVE (stay live)
 *   legacy profile pending    → application SUBMITTED + review case, farms PENDING (hidden until approved)
 *                               (DRAFT instead when there is no bio or no farm: nothing to review yet)
 *   legacy profile rejected   → application REJECTED (reason kept), farms PENDING
 *   organic pending/verified/rejected → certificate SUBMITTED (+ case) / VERIFIED (EXPIRED if past) / REJECTED
 *
 * Each migrated state is recorded as a "migrate" event in the workflow history.
 */
import type { Types } from 'mongoose';
import { Farmer } from '../../models/Farmer';
import { Farm } from '../../models/Farm';
import { WorkflowEvent } from '../../core/workflow';
import { OnboardingApplication } from '../../core/onboarding';
import { openCase } from '../../core/verification';
import { resolveDocumentRef } from '../../core/evidence';
import { Certificate } from './certificate.model';
import { ensureApplicationForFarmer, syncFarmer } from './service';
import type { CertificateState, FarmState, OnboardingState } from './definitions';

const SYSTEM = { role: 'system' };

async function setState(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: any,
  entityType: string,
  workflow: string,
  id: Types.ObjectId,
  from: string,
  to: string,
  reason?: string,
) {
  const doc = await model.findById(id, 'workflow').lean();
  const version = (doc?.workflow?.version ?? 0) + 1;
  await model.updateOne({ _id: id }, { $set: { 'workflow.state': to, 'workflow.version': version, 'workflow.updatedAt': new Date(), 'workflow.reason': reason ?? null } });
  await WorkflowEvent.create({ workflow, workflowVersion: 1, entityType, entityId: id, action: 'migrate', from, to, version, actor: SYSTEM, reason: reason ?? 'Migrated from the previous verification system' });
}

export async function migrateWorkflows(log: (msg: string) => void = () => {}) {
  const counts = { farmers: 0, farms: 0, certificates: 0, skipped: 0 };
  const cursor = Farmer.find({}).populate<{ user: { _id: Types.ObjectId; name: string } }>('user', 'name').cursor();
  for await (const farmer of cursor) {
    const existing = await OnboardingApplication.findOne({ program: 'farmer', 'subject.type': 'farmer', 'subject.id': farmer._id }).lean();
    const legacy = !existing || (existing.workflow.state === 'DRAFT' && existing.workflow.version === 0 && farmer.profileStatus !== 'unsubmitted');
    const userId = farmer.user?._id ?? (farmer.user as unknown as Types.ObjectId);

    if (legacy) {
      const app = await ensureApplicationForFarmer({ _id: farmer._id, user: userId });
      const farms = await Farm.find({ farmer: farmer._id }, '_id name').lean();
      let state: OnboardingState = 'DRAFT';
      if (farmer.profileStatus === 'verified') state = 'ACTIVE';
      else if (farmer.profileStatus === 'rejected') state = 'REJECTED';
      else if (farmer.profileStatus === 'pending' && farmer.bio && farms.length) state = 'SUBMITTED';

      // Carry the public profile into the application, so a resubmission does not start empty.
      await OnboardingApplication.updateOne(
        { _id: app._id },
        {
          $set: {
            'steps.personal': { values: { bio: farmer.bio, experienceYears: farmer.experienceYears, languages: farmer.languages, practices: farmer.practices.filter((p) => p !== 'certified-organic') }, completed: false, updatedAt: new Date() },
            ...(state !== 'DRAFT' ? { submittedAt: farmer.updatedAt } : {}),
          },
        },
      );
      if (state !== 'DRAFT') await setState(OnboardingApplication, 'onboardingApplication', 'farmer-onboarding', app._id, 'DRAFT', state, state === 'REJECTED' ? farmer.profileReviewNote : undefined);
      if (state === 'SUBMITTED') await openCase({ type: 'onboardingApplication', id: app._id }, userId, `Farmer application ${app.reference} · ${farmer.user?.name ?? 'Farmer'}`);

      const farmState: FarmState = state === 'ACTIVE' ? 'ACTIVE' : 'PENDING';
      for (const f of farms) {
        await setState(Farm, 'farm', 'farm-verification', f._id, 'PENDING', farmState);
        if (state === 'SUBMITTED') await openCase({ type: 'farm', id: f._id }, userId, `Farm: ${f.name}`);
        counts.farms++;
      }

      const oc = farmer.organicCertification;
      if (oc?.status && oc.status !== 'unsubmitted' && !(await Certificate.exists({ farmer: farmer._id }))) {
        const docs = oc.documentUrl ? [await resolveDocumentRef(String(userId), 'certificate', oc.documentUrl)] : [];
        const [cert] = await Certificate.create([{ farmer: farmer._id, user: userId, kind: 'organic', number: oc.certificateNumber, issuer: oc.issuer, validUntil: oc.validUntil, documents: docs }]);
        let cs: CertificateState = oc.status === 'verified' ? 'VERIFIED' : oc.status === 'rejected' ? 'REJECTED' : 'SUBMITTED';
        if (cs === 'VERIFIED' && oc.validUntil && oc.validUntil <= new Date()) cs = 'EXPIRED';
        await setState(Certificate, 'certificate', 'certificate-verification', cert._id, 'NOT_SUBMITTED', cs, cs === 'REJECTED' ? oc.reviewNote : undefined);
        if (cs === 'SUBMITTED') await openCase({ type: 'certificate', id: cert._id }, userId, 'Organic certificate');
        counts.certificates++;
      }
      await syncFarmer(farmer._id);
      counts.farmers++;
    } else {
      counts.skipped++;
    }

    // Farms saved before the workflow field existed (never through the migration above).
    const bare = await Farm.find({ farmer: farmer._id, 'workflow.state': { $exists: false } }, '_id').lean();
    const live = (await Farmer.findById(farmer._id, 'onboardingState').lean())?.onboardingState === 'ACTIVE';
    for (const f of bare) {
      await setState(Farm, 'farm', 'farm-verification', f._id, 'PENDING', live ? 'ACTIVE' : 'PENDING');
      counts.farms++;
    }
  }
  log(`Migrated ${counts.farmers} farmer(s), ${counts.farms} farm(s), ${counts.certificates} certificate(s); ${counts.skipped} already on workflows`);
  return counts;
}
