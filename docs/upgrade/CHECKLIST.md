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

## Phase 2: Listings and batches ✅ (see PHASE2_LISTINGS_BATCHES.md)
- [x] `productBatches`; listing workflow; publication gate on an approved, in-date batch
- [x] Listing organic claim requires a verified certificate; default false (migration cleared unbacked claims)
- [x] Revalidation rules on approved-batch edits (critical fields, >50% quantity increase)
- [x] Quality policy: self-declared with automated checks, or admin review per category (`QUALITY_REVIEW_CATEGORIES`)
- [x] Batch expiry job; listings move to the next in-date batch or expire
- [x] Order lines record the batch sold; batch code on the product page
- [x] Legacy `/inventory` create/edit mapped onto batches and the workflow; farm pause goes through the workflow
- [x] Guided listing UX: photos, gated organic switch, drafts, status panel, harvest batches, history, workflow filters, dashboard counts
- [x] Fixed: the edit form overwrote stock changed by orders or harvests
- [x] Tests: multiple batches, independent decisions, expiry, approved-batch edits, publication blocked, drafts, organic, traceability, migration
- [ ] Per-batch stock allocation (first in, first out) at checkout: deferred

## Accounts, payment and notifications (requested between Phases 2 and 3)
- [x] OTP login by SMS that also signs up new numbers (customer or farmer); password login kept
- [x] OTP limits: 5 min expiry, 30 s resend, 5 codes/hour/number, 5 wrong tries/code, per-IP limits; codes stored only as HMAC
- [x] Cash on delivery only (`ONLINE_PAYMENTS_ENABLED=false`); online option hidden at checkout and refused by the API
- [x] Notifications module: in-app inbox, SMS and email outbox with retries and backoff, dedupe, admin outbox health
- [x] Events: order placed / accepted / rejected / packed / on the way / delivered / cancelled; onboarding, farm, certificate, listing and batch decisions
- [x] Bell with unread count in the shop and every dashboard; notifications page per role
- [x] Tests: 12 new server tests; client query-area test
- [ ] MSG91 DLT templates registered and tested with a real phone (needs the account)
- [x] Delivery account merged into Admin: admins do deliveries as a team (docs/upgrade/ADMIN_DELIVERIES.md); old delivery accounts migrated to customers
- [ ] Per-user notification preferences (mute SMS): later

## Audit fixes (state, stock, verification)
- [x] Stock "set" and the edit form send the stock the farmer saw; refused with 409 STOCK_CHANGED if orders or harvests changed it (no more overselling from a stale screen). The Stock page follows the server while the farmer isn't typing
- [x] A lot that expires or is rejected takes its stock off sale (oldest-first assumption, once per lot); expiry job checks the oldest lots first
- [x] The on-sale flag (`isActive`) is written in the same atomic update as the listing state (`setFor` in the workflow engine)
- [x] A paused farm's listings don't go on sale when a lot is approved; they stay off until the farmer publishes
- [x] Verification: separate decisions (verify, ask for info, reject application, suspend farmer, per-farm verify/ask/reject); a live farmer is never "rejected"; "Rejected and suspended" tab to reopen or reinstate; queue and overview count from the real state; ID document, application details, farm photos and map on the card; certificate and ID open through a fresh signed link; audit entries only for what changed, with farm decisions recorded
- [x] COD payment amount follows cancelled farm parts
- [x] Photos: each uploaded photo is kept even if another fails; saving waits for uploads; extra photos reported; product page shows the catalogue photo only when the farmer has none; farm page falls back to farmer photos
- [x] A login code no longer cancels a pending reset code; admin "today" starts at midnight IST; stale payout and delivery-role leftovers removed
- [x] Tests: 11 new (`test/audit-fixes.test.ts`); 192/192 server, 23/23 client
- [ ] Remaining: admin screens for listings/batches review and the full case queue (Phase 4); photos per harvest lot and re-check on photo change (Phase 3); one audit trail; outbox screen; legacy `DELETE /inventory` through archive

## Phase 3: Geo-quality engine
- [ ] `core/geo` (distance, polygon, accuracy, risk) · `core/evidence` (private storage, sha256, versions)
- [ ] `qualityTemplates` (versioned) · `qualityInspections` · decision pipeline
- [ ] UX: GPS permission, accuracy feedback, capture, checklist, summary, resubmit
- [ ] Tests: geo-quality cases from §13

## Phase 4: Admin and inspector
- [ ] Admin permission levels (decided: no separate inspector or delivery account; admins inspect and deliver)
- [ ] (was) `inspector` role and permissions · queues · assignment · physical inspection requests

## Phase 5: Frontend state and UX
- [ ] `useMutation` and targeted invalidation · dashboards with a next action · Playwright end-to-end tests

## Phase 6: Reliability and reuse
- [x] Outbox dispatcher and notification retries (done early, with notifications) · [x] certificate and batch expiry jobs
- [ ] Backup and restore runbook · module boundary lint · extension guide
