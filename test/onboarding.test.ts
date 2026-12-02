/**
 * Farmer onboarding & verification: drafts, resume, validation, submission, review decisions,
 * resubmission, suspension, concurrency, certificates and re-verification of moved farms.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { auth, createAdmin, createFarm, eastKm, FARM_PHOTO, http, RAIPUR, registerUser, submitApplication, addListing, useDatabase } from './helpers';
import { WorkflowEvent } from '../src/core/workflow';
import { AuditLog } from '../src/core/audit';
import { Certificate, expireCertificates } from '../src/modules/farmer-onboarding';
import { validateStep, type StepDef } from '../src/core/forms';
import { defineWorkflow } from '../src/core/workflow';

useDatabase();

let admin: Awaited<ReturnType<typeof createAdmin>>;
const A = () => auth(admin.token);
const visible = async () => (await http().get(`/api/inventory?lng=${RAIPUR.lng}&lat=${RAIPUR.lat}&limit=50`)).body.data.map((l: { id: string }) => l.id);
const myApp = async (token: string) => (await http().get('/api/onboarding/me').set(auth(token))).body.data;
async function caseFor(type: string, subjectId: string) {
  const res = await http().get(`/api/verification/cases?type=${type}&limit=50`).set(A());
  return (res.body.data as { id: string; subject: { id: string } }[]).find((c) => c.subject.id === subjectId);
}
const decide = (caseId: string, body: Record<string, unknown>) => http().post(`/api/verification/cases/${caseId}/decision`).set(A()).send(body);

beforeAll(async () => {
  admin = await createAdmin();
});

describe('form engine', () => {
  const step: StepDef = {
    id: 's',
    title: 'S',
    fields: [
      { name: 'has', type: 'boolean', label: 'Has', required: true },
      { name: 'num', type: 'text', label: 'Number', required: true, min: 3, showIf: { field: 'has', equals: true } },
      { name: 'until', type: 'date', label: 'Until', future: true },
    ],
  };
  it('enforces required fields only when complete, and only for visible questions', () => {
    expect(validateStep(step, {}, 'draft').ok).toBe(true);
    expect(validateStep(step, { has: true }, 'complete').errors).toEqual([{ field: 'num', message: 'Number is required' }]);
    const hidden = validateStep(step, { has: false, num: 'stale answer' }, 'complete');
    expect(hidden.ok).toBe(true);
    expect(hidden.values).toEqual({ has: false }); // answers to hidden questions are dropped
    expect(validateStep(step, { has: false, until: '2001-01-01' }, 'draft').errors[0].message).toBe('Must be a future date');
  });
  it('rejects workflow definitions that reference unknown states', () => {
    expect(() => defineWorkflow({ id: 'x', version: 1, states: ['A'], initial: 'A', transitions: [{ action: 'go', from: ['A'], to: 'B' as 'A', roles: ['x'] }] })).toThrow(/unknown state "B"/);
  });
});

describe('farmer registration', () => {
  it('saves drafts, resumes after login, validates each step and refuses incomplete submissions', async () => {
    const f = await registerUser('farmer');
    const app = await myApp(f.token);
    expect(app.application.state).toBe('DRAFT');
    // A draft keeps partial answers; a later draft of another field does not wipe the first.
    await http().patch(`/api/onboarding/${app.application.id}/steps/personal?mode=draft`).set(auth(f.token)).send({ bio: 'Twenty years of paddy and vegetables.' }).expect(200);
    await http().patch(`/api/onboarding/${app.application.id}/steps/personal?mode=draft`).set(auth(f.token)).send({ district: 'Durg' }).expect(200);
    // Resume after logging in again: the server, not the browser, holds the answers.
    const login = await http().post('/api/auth/login').send({ identifier: f.phone, password: 'pass1234' });
    const resumed = await myApp(login.body.data.token);
    expect(resumed.application.steps[0].values).toMatchObject({ bio: 'Twenty years of paddy and vegetables.', district: 'Durg' });
    expect(resumed.application.steps[0].complete).toBe(false);

    // Completing a step checks every required field, with field-level messages.
    const bad = await http().patch(`/api/onboarding/${app.application.id}/steps/personal`).set(auth(f.token)).send({ pincode: '12', idLast4: '123456' });
    expect(bad.status).toBe(400);
    const fields = bad.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['experienceYears', 'addressLine', 'pincode', 'idType', 'idLast4', 'idDocument']));

    // The farm step needs a farm; submission lists what is missing.
    expect((await http().patch(`/api/onboarding/${app.application.id}/steps/farm`).set(auth(f.token)).send({})).body.error.message).toBe('Add at least one farm');
    const submit = await http().post(`/api/onboarding/${app.application.id}/submit`).set(auth(f.token)).send({});
    expect(submit.status).toBe(422);
    expect(submit.body.error.code).toBe('INCOMPLETE_APPLICATION');
  });

  it('refuses invalid farm locations and asks for a farm photo', async () => {
    const f = await registerUser('farmer');
    const body = { name: 'Nowhere Farm', city: 'Raipur', address: { line1: 'x road', state: 'Chhattisgarh', pincode: '492001' }, deliveryRadiusKm: 5 };
    expect((await http().post('/api/farms').set(auth(f.token)).send({ ...body, location: { lng: 181, lat: 21 } })).status).toBe(400);
    await http().post('/api/farms').set(auth(f.token)).send({ ...body, location: RAIPUR }).expect(201);
    const app = await myApp(f.token);
    const r = await http().patch(`/api/onboarding/${app.application.id}/steps/farm`).set(auth(f.token)).send({});
    expect(r.status).toBe(400);
    expect(r.body.error.message).toBe('Add at least one photo of Nowhere Farm');
  });

  it('only shows a farmer after approval; a request for information unlocks editing and resubmission', async () => {
    const f = await createFarm({ approved: false });
    const item = await addListing(f.token, 'tomato');
    const appId = await submitApplication(f.token);
    expect(await visible()).not.toContain(item);
    // Submitting again is not a second submission.
    expect((await http().post(`/api/onboarding/${appId}/submit`).set(auth(f.token)).send({})).body.error.code).toBe('INVALID_TRANSITION');

    const c = (await caseFor('onboardingApplication', appId))!;
    expect((await decide(c.id, { action: 'request_info' })).status).toBe(400); // reason required
    await decide(c.id, { action: 'request_info', reason: 'Upload a clearer ID photo' }).expect(200);
    const waiting = await myApp(f.token);
    expect(waiting.application).toMatchObject({ state: 'ACTION_REQUIRED', reason: 'Upload a clearer ID photo', editable: true });
    expect(waiting.nextStep).toMatch(/more information/);
    expect((await http().get('/api/farmers/me').set(auth(f.token))).body.data.farmer.profileReviewNote).toBe('Upload a clearer ID photo');

    await http().patch(`/api/onboarding/${appId}/steps/personal`).set(auth(f.token)).send({ idDocument: 'https://example.org/clear-id.jpg' }).expect(200);
    await http().post(`/api/onboarding/${appId}/submit`).set(auth(f.token)).send({}).expect(200);
    expect((await caseFor('onboardingApplication', appId))).toBeTruthy(); // back in the queue
    const reopened = (await caseFor('onboardingApplication', appId))!;
    await decide(reopened.id, { action: 'approve' }).expect(200);
    const farmCase = (await caseFor('farm', f.farmId))!;
    await decide(farmCase.id, { action: 'approve' }).expect(200);
    expect(await visible()).toContain(item);

    // Every transition is in the history and the audit log, with actor and reason.
    const events = await WorkflowEvent.find({ entityType: 'onboardingApplication', entityId: appId }).sort({ version: 1 }).lean();
    expect(events.map((e) => e.to)).toEqual(['SUBMITTED', 'ACTION_REQUIRED', 'SUBMITTED', 'APPROVED', 'ACTIVE']);
    expect(events[1]).toMatchObject({ reason: 'Upload a clearer ID photo', actor: { role: 'admin' } });
    expect(await AuditLog.countDocuments({ 'entity.id': appId })).toBe(5);
  });

  it('lets a rejected farmer correct and resubmit, and a suspension hides them', async () => {
    const f = await createFarm({ approved: false });
    const item = await addListing(f.token, 'onion');
    const appId = await submitApplication(f.token);
    const c = (await caseFor('onboardingApplication', appId))!;
    await decide(c.id, { action: 'reject', reason: 'ID does not match the name' }).expect(200);
    expect((await myApp(f.token)).application).toMatchObject({ state: 'REJECTED', editable: true });
    await http().post(`/api/onboarding/${appId}/submit`).set(auth(f.token)).send({}).expect(200);
    await decide((await caseFor('onboardingApplication', appId))!.id, { action: 'approve' }).expect(200);
    await decide((await caseFor('farm', f.farmId))!.id, { action: 'approve' }).expect(200);
    expect(await visible()).toContain(item);

    // Suspension: the case is closed, so decide through a reopened one via the compatibility endpoint.
    await http().post(`/api/admin/farmers/${f.farmerId}/verification`).set(A()).send({ profile: 'rejected', note: 'Repeated complaints' }).expect(409); // a live farmer is suspended, not rejected
    await http().post(`/api/admin/farmers/${f.farmerId}/verification`).set(A()).send({ profile: 'suspended', note: 'Repeated complaints' }).expect(200);
    expect((await myApp(f.token)).application.state).toBe('SUSPENDED');
    expect(await visible()).not.toContain(item);
    await http().post(`/api/admin/farmers/${f.farmerId}/verification`).set(A()).send({ profile: 'verified', note: 'Resolved' }).expect(200);
    expect((await myApp(f.token)).application.state).toBe('ACTIVE');
    expect(await visible()).toContain(item);
  });
});

describe('review concurrency', () => {
  it('stops two reviewers deciding the same case on stale information', async () => {
    const other = await createAdmin();
    const f = await createFarm({ approved: false });
    const appId = await submitApplication(f.token);
    const c = (await caseFor('onboardingApplication', appId))!;

    const mine = await http().post(`/api/verification/cases/${c.id}/assign`).set(A()).send({});
    expect(mine.status).toBe(200);
    const theirs = await http().post(`/api/verification/cases/${c.id}/assign`).set(auth(other.token)).send({});
    expect(theirs.status).toBe(409);
    expect(theirs.body.error.code).toBe('CASE_ASSIGNED');
    expect((await http().post(`/api/verification/cases/${c.id}/decision`).set(auth(other.token)).send({ action: 'approve' })).body.error.code).toBe('CASE_ASSIGNED');

    // Taking over is explicit; then a decision based on the version seen before the takeover is stale.
    const seen = mine.body.data.subject.version;
    await http().post(`/api/verification/cases/${c.id}/assign`).set(auth(other.token)).send({ force: true }).expect(200);
    await http().post(`/api/verification/cases/${c.id}/decision`).set(auth(other.token)).send({ action: 'request_info', reason: 'Need land record', expectedVersion: seen }).expect(200);
    const late = await http().post(`/api/verification/cases/${c.id}/assign`).set(A()).send({ force: true });
    expect(late.status).toBe(409); // closed: waiting for the farmer
    expect(late.body.error.code).toBe('CASE_CLOSED');
  });

  it('refuses a decision when the subject changed since the reviewer loaded it', async () => {
    const f = await createFarm({ approved: false });
    const appId = await submitApplication(f.token);
    const c = (await caseFor('onboardingApplication', appId))!;
    const loaded = (await http().get(`/api/verification/cases/${c.id}`).set(A())).body.data;
    await http().post(`/api/onboarding/${appId}/withdraw`).set(auth(f.token)).send({}).expect(200); // farmer withdraws meanwhile
    const r = await decide(c.id, { action: 'approve', expectedVersion: loaded.subject.version });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('STALE_STATE');
  });
});

describe('organic certificates', () => {
  it('shows organic only for a verified certificate, and drops it when the certificate expires', async () => {
    const f = await createFarm({ approved: false });
    const item = await addListing(f.token, 'spinach');
    const nextYear = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
    // Claiming organic requires the certificate details and a document.
    const me = await myApp(f.token);
    const missing = await http().patch(`/api/onboarding/${me.application.id}/steps/certification`).set(auth(f.token)).send({ claimsOrganic: true, certificateNumber: 'PGS-123' });
    expect(missing.body.error.details.map((d: { field: string }) => d.field)).toEqual(expect.arrayContaining(['issuer', 'issuedOn', 'validUntil', 'document']));
    await submitApplication(f.token, { claimsOrganic: true, certificateNumber: 'PGS-123', issuer: 'PGS-India', issuedOn: '2025-04-01', validUntil: nextYear, document: 'https://example.org/pgs-123.pdf' });

    const cert = (await Certificate.findOne({ farmer: f.farmerId }).lean())!;
    expect(cert.workflow.state).toBe('SUBMITTED');
    await decide((await caseFor('onboardingApplication', (await myApp(f.token)).application.id))!.id, { action: 'approve' }).expect(200);
    await decide((await caseFor('farm', f.farmId))!.id, { action: 'approve' }).expect(200);
    const organic = async () => (await http().get(`/api/inventory?lng=${RAIPUR.lng}&lat=${RAIPUR.lat}&organic=true&limit=50`)).body.data.map((l: { id: string }) => l.id);
    expect(await visible()).toContain(item);
    expect(await organic()).not.toContain(item); // live, but not organic until the certificate is verified
    await decide((await caseFor('certificate', String(cert._id)))!.id, { action: 'approve' }).expect(200);
    expect(await organic()).toContain(item);

    // The expiry job revokes the badge the day validity ends.
    expect(await expireCertificates(new Date(Date.now() + 400 * 86_400_000))).toBe(1);
    expect((await Certificate.findById(cert._id).lean())!.workflow.state).toBe('EXPIRED');
    expect((await http().get('/api/farmers/me').set(auth(f.token))).body.data.farmer.organicCertification.status).toBe('rejected');

    // Renewing sends it back to review; removing it is possible.
    await http().put('/api/certificates/organic').set(auth(f.token)).send({ claimsOrganic: true, certificateNumber: 'PGS-124', issuer: 'PGS-India', issuedOn: '2026-04-01', validUntil: nextYear, document: 'https://example.org/pgs-124.pdf' }).expect(200);
    expect((await Certificate.findById(cert._id).lean())!.workflow.state).toBe('SUBMITTED');
    await http().delete('/api/certificates/organic').set(auth(f.token)).expect(200);
    expect((await Certificate.findById(cert._id).lean())!.workflow.state).toBe('NOT_SUBMITTED');
  });

  it('cannot verify a certificate past its validity date', async () => {
    const f = await createFarm();
    await http().put('/api/farmers/profile').set(auth(f.token)).send({ organicCertification: { certificateNumber: 'NPOP-9', issuer: 'NPOP', validUntil: '2020-01-01', documentUrl: 'https://example.org/old.pdf' } }).expect(200);
    const cert = (await Certificate.findOne({ farmer: f.farmerId }).lean())!;
    const r = await decide((await caseFor('certificate', String(cert._id)))!.id, { action: 'approve' });
    expect(r.body.error.code).toBe('CERTIFICATE_EXPIRED');
  });
});

describe('farm re-verification', () => {
  it('re-checks a verified farm that moves, and keeps it live for small corrections', async () => {
    const f = await createFarm();
    const item = await addListing(f.token, 'tomato');
    expect(await visible()).toContain(item);
    // 100 m: a pin correction.
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ location: { lng: eastKm(0.1), lat: RAIPUR.lat } }).expect(200);
    expect(await visible()).toContain(item);
    // 2 km: a different place — hidden until verified again.
    await http().put(`/api/farms/${f.farmId}`).set(auth(f.token)).send({ location: { lng: eastKm(2), lat: RAIPUR.lat }, images: [FARM_PHOTO] }).expect(200);
    expect(await visible()).not.toContain(item);
    const c = (await caseFor('farm', f.farmId))!;
    expect(c).toBeTruthy();
    await decide(c.id, { action: 'approve' }).expect(200);
    expect(await visible()).toContain(item);
  });
});

describe('documents', () => {
  it('registers links when storage is not configured and only lets the owner or a reviewer open them', async () => {
    const f = await registerUser('farmer');
    const other = await registerUser('farmer');
    expect((await http().post('/api/documents/sign').set(auth(f.token)).send({ kind: 'certificate' })).body.error.code).toBe('UPLOADS_DISABLED');
    const doc = await http().post('/api/documents').set(auth(f.token)).send({ kind: 'certificate', url: 'https://example.org/c.pdf' }).expect(201);
    const path = `/api/documents/${doc.body.data.id}/url`;
    expect((await http().get(path).set(auth(f.token))).body.data.url).toBe('https://example.org/c.pdf');
    expect((await http().get(path).set(A())).status).toBe(200);
    expect((await http().get(path).set(auth(other.token))).status).toBe(403);
    // Photos still have to come from an allowed image host.
    expect((await http().post('/api/documents').set(auth(f.token)).send({ kind: 'farm-photo', url: 'https://evil.example/x.jpg' })).status).toBe(400);
  });
});
