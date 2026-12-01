# Upgrade Implementation Checklist

Resume point for any session. Tick an item only after its tests have run. Details: [PHASE0_AUDIT.md](PHASE0_AUDIT.md).

Baseline: server `5582243`, client `ead15a4`, 138/138 backend tests.

## Phase 0: Audit
- [x] Backend audit (models, routes, services, jobs, tests)
- [x] Frontend audit (routes, state, forms, upload, admin UI, tests)
- [x] Gap report and phase plan
- [x] Decisions: hide pending farmers until approved; keep delivery and admin panels unchanged; Cloudinary private storage behind an adapter; OTP later

## Phase 1: Registration and verification ✅ (see PHASE1_ONBOARDING.md)
- [x] `core/workflow`: definitions, `transition()`, guards, optimistic version, `workflowEvents`
- [x] `core/audit`: `auditLogs` with before/after (`AdminAction` kept for the existing audit page)
- [x] `core/idempotency`: `Idempotency-Key` middleware and store
- [x] `core/forms`: versioned form schema, conditional fields, draft vs complete
- [x] `core/onboarding`: applications, step PATCH, drafts, submit, reference number
- [x] `core/verification`: cases, assignment, decisions (approve, reject, request info, suspend, reopen)
- [x] `core/evidence`: private documents (Cloudinary private behind an adapter; link fallback)
- [x] Farmer, farm and certificate state machines; `certificates` collection; certificate expiry job
- [x] Migration script (idempotent); mirrors of `profileStatus` and `organicCertification`
- [x] Discovery and checkout gate: farmer ACTIVE and farm ACTIVE (algo:check rerun: all passed)
- [x] Fixes: empty-profile queue, rejection dead end, certificate removal/validUntil, concurrent decisions, farm relocation
- [x] Client: onboarding wizard (stepper, auto-save, resume, URL step, per-step validation), dashboard status
- [x] Client: private document input; radius max 50; certificate removal
- [ ] Client: admin case queue (deferred to Phase 4; existing admin panel kept, as requested)
- [x] Tests: 12 new server tests (registration, resume, validation, request info, rejection and resubmission, suspension, concurrency, certificates, expiry, relocation, documents) and 3 client unit tests
- [ ] Not verified: private upload against a live Cloudinary account (no keys on this server)

## Phase 2: Listings and batches
- [ ] `productBatches`; listing workflow; publication gate on an approved batch
- [ ] Listing organic claim requires a verified certificate; default false
- [ ] Revalidation rules on approved-batch edits
- [ ] Guided listing UX: product, batch, photos, preview, draft
- [ ] Tests: multiple batches, expiry, approved-batch edit, publication blocked

## Phase 3: Geo-quality engine
- [ ] `core/geo` (distance, polygon, accuracy, risk) · `core/evidence` (private storage, sha256, versions)
- [ ] `qualityTemplates` (versioned) · `qualityInspections` · decision pipeline
- [ ] UX: GPS permission, accuracy feedback, capture, checklist, summary, resubmit
- [ ] Tests: geo-quality cases from §13

## Phase 4: Admin and inspector
- [ ] `inspector` role and permissions · queues · assignment · physical inspection requests

## Phase 5: Frontend state and UX
- [ ] `useMutation` and targeted invalidation · dashboards with a next action · Playwright end-to-end tests

## Phase 6: Reliability and reuse
- [ ] Outbox dispatcher and notification retries · certificate and batch expiry jobs
- [ ] Backup and restore runbook · module boundary lint · extension guide
