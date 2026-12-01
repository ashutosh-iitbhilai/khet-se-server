# Phase 0: Existing Codebase Audit and Upgrade Plan

Scope: farmer onboarding, verification, listings and batches, geo-tagged quality checks, admin review, frontend state.
Baseline: server `5582243` and client `ead15a4`. Backend tests: **138/138 pass** (`npm test`, run during this audit).

## 1. What exists today

### Backend (`server/src`, about 9,900 lines of TypeScript)

The code is layered by kind (`routes/`, `controllers/`, `services/`, `models/`, `validators/`), not by module. Controllers are thin and business rules live in services, so moving to modules is a reorganisation, not a rewrite.

| Area | Implementation | State |
|---|---|---|
| Identity | `User` (roles: customer/farmer/delivery/admin; status), `Session` (refresh rotation), JWT cookies, Google OAuth, password reset, rate limits | Solid. No inspector role and no OTP/SMS. |
| Farmer profile | `Farmer`: `profileStatus` and a nested `organicCertification.status` (`unsubmitted/pending/verified/rejected`) | Two status fields, no workflow, no history (see problems below). |
| Farm | `Farm`: GeoJSON point, address, `deliveryRadiusKm`, images, `isActive`, `deliveryAvailable` | No verification state, no boundary, and no farm-level evidence. |
| Catalogue | `Product` (shared definition, shelf life) | Good. This already is the product catalogue. |
| Listing | `Inventory` (`inventory` collection): price, unit, stock, reserved, MOQ, harvest/expiry, `organicClaim`, `isActive`; unique `{farm, product}` | Listing and batch are merged: one harvest date per listing. |
| Sellable rule | `recommendation/sellable.ts`: one rule shared by search, profiles and checkout | Good. This is the right place to add new publication gates. |
| Orders | Per-farm groups; pure transition table `order/rules.ts`; transactions; idempotency key on checkout; reservation audit job | Good, and must not regress. |
| Audit | `AdminAction`: admin decisions only, with a note and no before/after values | Partial. |
| Uploads | Signed direct browser-to-Cloudinary upload (`farm`/`product`/`certificate`), images only | Public URLs: no private storage, no checksum, no metadata record. |
| Jobs | In-process interval jobs: unpaid/unaccepted expiry, stock check, payment reconcile | No expiry jobs for certificates or batches, no notifications, no outbox. |
| Notifications | `email.service.ts` (password reset only) | No in-app notifications. |

### Frontend (`client`)

- **Routes per role:**
  - `(shop)`, `(auth)`
  - `farmer/*`: overview, farm, products, inventory, orders, settings
  - `delivery/*`
  - `admin/*`: overview, verification, users, orders, payments, audit
  - Guarded on the client by `RequireRole`; the API enforces access.
- **State:**
  - TanStack Query v5 through `hooks/useFetch.ts`; no `useMutation`.
  - `lib/api.ts` emits a "changed" event after every write, and that event refetches the affected areas.
  - react-hook-form and zod are used in every form.
  - localStorage holds only the cart snapshot and location, nothing authoritative.
- **UI kit:** Tailwind with every border radius set to 0 (square corners), shadcn-style primitives, Leaflet `MapPicker` with GPS and place search, `ImageListInput` (Cloudinary), and admin `Table`/`Tabs`/`ReasonDialog`. There is no stepper or wizard and no document upload.
- **Tests:** three Vitest unit files in `lib/`. No component or end-to-end tests.

## 2. Problems found

### Correctness and trust (fix first)

1. **Unverified farmers sell immediately.** Discovery and checkout hide only `profileStatus === 'rejected'` (`recommendation/candidates.ts:92`, `order/quote.service.ts:101`). A farmer who has just registered, with an empty profile, can add a farm and listings that customers can see and buy. Nothing in the client gates this either.
2. **The verification queue fills with empty profiles.** `Farmer.profileStatus` defaults to `pending` when the account is created (`models/Farmer.ts`). There is no "submitted" step, so admins review blank applications. Admins can also verify a profile that has no farm.
3. **Rejection is a dead end.** `upsertProfile` never moves `rejected` back to review, and the UI says "call support". There is no way to resubmit.
4. **The organic listing claim is self-declared and defaults to true** (`Inventory.organicClaim` default `true`; `ListingForm` default `true`). It is shown to customers without any link to the certificate. *Ranking is correct*, because the organic score uses the verified certificate only (`recommendation.service.ts:85`). The displayed claim is not.
5. **Certificate edge cases:**
   - Changing only `validUntil` does not trigger re-review.
   - An existing certificate cannot be removed.
   - Nothing marks a certificate as expired when `validUntil` passes.
   - The certificate is a pasted URL, even though the `certificate` upload kind exists on the server.
6. **No history or concurrency for decisions.** A decision overwrites the status fields, and two admins deciding at once both "win" (last write wins). The audit records only the note, not the previous and new values.

### Gaps against the target

- **Workflow:**
  - There is no workflow engine or `workflowEvents`, and no farm verification state.
  - Verification has no reviewer assignment, no "action required" (request more information) and no suspension per entity.
  - There are no batches, so one listing has one harvest date and there is no per-harvest traceability.
- **Quality and evidence:**
  - There is no quality inspection, checklist template, evidence record or GPS capture on evidence.
  - Evidence is not private and has no checksum or duplicate detection.
- **Platform:**
  - There are no in-app notifications and no outbox.
  - There is no inspector role.
  - Idempotency exists only for checkout.
- **Frontend:**
  - There is no wizard, draft or resume: the farm and profile are two forms on one long page.
  - Only `farms[0]` can be edited.
  - Listing photos cannot be added: the schema has the field but no input is rendered.
  - Server field errors are not mapped for `address.*`, `location` or `organicCertification.*`.
  - The radius slider maxes at 30 km while the API allows 50.
  - `marketplace.service.ts` duplicates the API client without 401 refresh.

## 3. Proposed architecture

Keep the **modular monolith**. New code goes into explicit modules. Existing code moves into modules only when a phase touches it, so working code is not churned.

```
server/src/
  core/                      reusable, no Khet Se knowledge
    workflow/                definitions, transition(), guards, workflowEvents, optimistic version
    audit/                   auditLogs (actor, action, before/after, reason); AdminAction kept and written through it
    evidence/                documents/evidence records, storage adapter, checksum, versions, signed read URLs
    forms/                   versioned form and checklist schemas, conditional rules, validation (Zod built from schema)
    geo/                     distance, geofence (radius/polygon), GPS accuracy, risk flags (wraps geo.service)
    onboarding/              applications, steps, drafts, submit, reference numbers (driven by a form definition)
    verification/            cases (subject = farmer/farm/certificate/...), assignment, decisions
    notifications/           notifications collection, outbox dispatcher job with retries, email adapter
    idempotency/             Idempotency-Key middleware and store (generalises checkout's key)
  modules/                   Khet Se domain
    farmer/ farm/ catalogue/ listing/ batch/ quality/ inventory/ marketplace/
    recommendation/ order/ delivery/ payment/ admin/
  config/workflows/          Khet Se workflow, form and checklist definitions (the configurable part)
```

Rules:
- A module exposes `index.ts` (its service API and types). Other modules import only that file, never its models. This will be enforced with an ESLint `no-restricted-imports` rule.
- `core/*` never imports `modules/*`. Khet Se behaviour comes in through definitions in `config/workflows/`. That separation is what makes the core reusable for another marketplace.

### Workflow engine (core of everything)

- **Definition:** a workflow is `{ id, version, states, initial, transitions: [{ from, to, action, roles, guard?, requiresReason? }] }`.
- **State on the entity:** each entity stores `workflow: { state, version }`.
- **Transitions:** `transition(entity, action, actor, {reason, idempotencyKey})` does the following:
  - checks the role and the current state;
  - runs the guard (business prerequisites);
  - applies the change with `findOneAndUpdate({ _id, 'workflow.state': from, 'workflow.version': v })`, which is the optimistic lock (a conflict returns 409);
  - in the **same transaction**, appends a `workflowEvents` record and an outbox record for notifications and audit.
- **State machines:** the six from the brief (onboarding, farm, certificate, listing, batch quality, plus the existing order groups) become definitions.
- **Order groups:** they keep their current tested `rules.ts`. They will be adapted to the engine only behind the same tests, so checkout stays untouched.

### Data model changes

| Collection | Change |
|---|---|
| `farmerProfiles` | Keep the `farmers` collection. Add `workflow` (onboarding state). `profileStatus` stays as a **derived, read-only mirror** during migration so discovery code and the client keep working. |
| `farms` | Add `workflow` (verification state), optional `boundary` (GeoJSON Polygon) and evidence references. |
| `certificates` | **New** (moved out of `Farmer.organicCertification`): issuer, number, dates, evidence and workflow. The nested field stays as a mirror until the client switches. |
| `onboardingApplications` | New: farmer, form definition and version, per-step data, draft or submitted state, reference number. |
| `verificationCases` | New: subject type and id, assignee, decisions (bounded; history lives in `workflowEvents`). |
| `listings` | Keep the **`inventory` collection** as the listing (renaming it would break geo indexes and checkout). Add a listing `workflow`. Listing stock stays authoritative for checkout. |
| `productBatches` | New: listing, farm, harvest/expiry, quantity, organic claim, quality `workflow`, traceability code. |
| `qualityTemplates` | New, versioned per category. |
| `qualityInspections` | New: batch, type, GPS (point, accuracy, captured at), answers, evidence references, geo/risk results, decision. |
| `documents` | New: evidence metadata (storage key, MIME type, size, sha256, uploader, captured at, `supersedes`). Never overwritten. |
| `workflowEvents`, `auditLogs`, `notifications`, `outbox`, `idempotencyKeys` | New. Append-only, with TTL where it fits (idempotency keys). |

**Migration:** one idempotent script (`npm run migrate`). It sets workflow states from today's fields. Existing data stays valid and nothing is dropped.

### Batches and checkout (stock safety kept)

- A batch records a physical harvest and its quality. The listing stays the unit customers buy, with one stock number.
- **Publication gate:** a listing is sellable only if it has at least one batch in `APPROVED` quality state that is not expired. The listing's harvest date and expiry come from its freshest approved batch.
- **Stock:** batch quantities sum into listing stock when a batch is approved.
- **Checkout:** it still reserves listing stock in the same transaction, so oversell protection, the 8→15→25 km radius widening, scoring and the diversity penalty are **unchanged**.
- **Per-batch allocation** (first in, first out) at checkout is listed as a later, optional step.

### Geo-quality pipeline

Steps: submit → evidence check → geo check → checklist check → risk → auto-decision or review → decision.

- **Evidence check:** type, size, sha256, duplicates across inspections.
- **Geo check:**
  - distance from the farm point ≤ the configured radius;
  - inside the farm polygon when there is one;
  - accuracy ≤ the threshold;
  - capture time close to the server time.
- **Checklist check:** required answers, conditional questions, and mandatory failures, which **always block publication whatever the score**.
- **Risk flags:**
  - stale or future timestamps;
  - accuracy too good (0 m, suggesting a spoofed location);
  - the same coordinates reused across inspections;
  - a duplicate photo hash.
- **Outcome:** a high-risk or "manual review" template result goes to the admin or inspector queue. GPS is treated as a signal, never as proof.

## 4. Decisions needed before Phase 1

1. **Existing farmers when the gate turns on.** Discovery will show only `ACTIVE` farmers.
   - Recommended: migrate existing `verified` farmers to `ACTIVE` and existing `pending` farmers to `UNDER_REVIEW`; pending farmers' listings are then hidden until approved.
   - Alternative: keep them selling during a grace period.
2. **Private evidence storage.**
   - Recommended: Cloudinary `authenticated` delivery (already configured, no new infrastructure), with signed time-limited read URLs.
   - Alternative: a local private directory on the server streamed through the API. This is simpler, but it must be backed up and cannot scale past one server.
3. **Phone verification.** There is no SMS provider today. Plan: keep password plus optional email verification, and add an `OtpProvider` integration point (no-op until a provider such as MSG91 is configured).

## 5. Phase plan (each phase ends with tests run and documented)

| Phase | Delivers | Main risk |
|---|---|---|
| 1 Registration and verification | `core/workflow`, `core/audit`, `core/forms`, `core/onboarding`, `core/verification`, `core/idempotency`. Farmer, farm and certificate state machines; migration; the discovery gate; a farmer onboarding wizard (drafts, resume, reference number); an admin case queue with approve, reject, request information, suspend and reopen; certificate upload; fixes for problems 1–6. | Changing the discovery gate (covered by the algorithm checker and the regression suite) |
| 2 Listings and batches | `productBatches`; listing workflow; guided listing creation with drafts, batches and photos; listing organic claim allowed only with a verified certificate; revalidation rules. | Stock semantics (listing stock stays authoritative) |
| 3 Geo-quality engine | `core/geo`, `core/evidence`, `qualityTemplates`, `qualityInspections`, the pipeline and risk flags; GPS and evidence capture UI. | Private storage set-up |
| 4 Admin and inspector | `inspector` role, assignment, queues (applications, farms, certificates, inspections, physical requests, reinspection, suspended), decision history. | n/a |
| 5 Frontend state and UX | `useMutation` with targeted invalidation, dashboards with a next action per status, error mapping, Playwright end-to-end tests (refresh, login recovery, back/forward, mobile, offline). | n/a |
| 6 Reliability and reuse | Outbox dispatcher, notification retries, expiry jobs, backup and restore runbook, extension docs, module boundary lint. | n/a |

Every phase reruns the 138 existing backend tests and `npm run algo:check` to prove marketplace behaviour is unchanged.
