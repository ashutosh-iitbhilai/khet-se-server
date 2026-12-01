# Phase 1: Farmer Registration and Verification

Status: implemented and tested (server 150/150 tests, client 23/23, algorithm checker passing, flow checked in the browser).
Audit and plan: [PHASE0_AUDIT.md](PHASE0_AUDIT.md). Progress: [CHECKLIST.md](CHECKLIST.md).

## What changed for people

- **Farmers:**
  - New farmers fill in a 4-step application at `/farmer/onboarding`: about you, farm, organic certification, review and submit. Answers are auto-saved on the server, so the application can be resumed on any device after logging in.
  - Each step is validated field by field.
  - Each application gets a reference number such as `KSF-2612-87PZS7`.
  - The dashboard always shows the status and the next action.
- **Customers** see a farmer's produce only when the farmer is **ACTIVE** (application approved and at least one farm verified) and the farm is **ACTIVE**. The organic badge needs a **verified, unexpired** certificate.
- **Admins** use the same verification screen as before. Its Verify and Reject buttons now drive the workflows underneath, so history, concurrency checks and activation come with them. A new verification-case API is ready for the Phase 4 review queues.
- **Delivery partners:** nothing changed.

## Modules

```
src/core/                       reusable — knows nothing about farming
  workflow/   definition.ts     defineWorkflow, availableActions
              engine.ts         transition(): role + state check, guard, optimistic lock, history + audit in one transaction
              models.ts         workflowEvents collection, workflowField() sub-schema
  audit/                        auditLogs (actor, action, entity, before/after, reason)
  idempotency/                  Idempotency-Key middleware (replay on retry, 409 while in progress)
  forms/                        versioned form definitions → validation; conditional fields; drafts vs complete
  onboarding/                   applications, programs, steps, submit, reference numbers
  verification/                 cases, subjects, assign/claim, decide, queue
  evidence/                     private documents (signed upload, verified registration, short-lived read links)
  geo/                          distance, point-in-polygon
src/modules/farmer-onboarding/  Khet Se configuration and rules
  definitions.ts                the 3 workflows + the onboarding form (the file another marketplace edits)
  service.ts                    program/subject registration, activation, legacy mirrors, admin compatibility, expiry job
  certificate.model.ts          certificates collection
  visibility.ts                 who customers can see (MARKETPLACE_FARMER / MARKETPLACE_FARM)
  routes.ts                     /onboarding, /verification, /documents, /certificates
  migrate.ts                    idempotent migration of existing data
```

Other modules import only `modules/farmer-onboarding/index.ts`.

## State machines

```mermaid
stateDiagram-v2
  direction LR
  state "Farmer onboarding" as O {
    [*] --> DRAFT
    DRAFT --> SUBMITTED: submit (farmer)
    SUBMITTED --> UNDER_REVIEW: start_review / claim
    SUBMITTED --> APPROVED: approve
    UNDER_REVIEW --> APPROVED: approve
    SUBMITTED --> ACTION_REQUIRED: request_info*
    UNDER_REVIEW --> ACTION_REQUIRED: request_info*
    ACTION_REQUIRED --> SUBMITTED: submit (farmer)
    UNDER_REVIEW --> REJECTED: reject*
    REJECTED --> SUBMITTED: submit (farmer)
    REJECTED --> UNDER_REVIEW: reopen*
    APPROVED --> ACTIVE: activate (system, needs a VERIFIED farm)
    ACTIVE --> SUSPENDED: suspend*
    SUSPENDED --> APPROVED: reinstate*
    SUBMITTED --> WITHDRAWN: withdraw (farmer)
    WITHDRAWN --> SUBMITTED: submit (farmer)
  }
```

`*` means a reason is required.

**Farm:**
- PENDING → UNDER_REVIEW → VERIFIED → ACTIVE (when the farmer is ACTIVE)
- Branches: ACTION_REQUIRED, REJECTED (the farmer resubmits), SUSPENDED (reinstated to VERIFIED)
- `relocate` (system): a VERIFIED or ACTIVE farm whose pin moves more than **200 m** goes back to PENDING and a review case opens. Smaller pin corrections keep it live.

**Certificate:**
- NOT_SUBMITTED → SUBMITTED → UNDER_REVIEW → VERIFIED
- Branches: ACTION_REQUIRED, REJECTED, EXPIRED (hourly job when `validUntil` passes), REVOKED
- Any change to the details goes back to SUBMITTED; `withdraw` removes the certificate.
- A certificate past its date cannot be approved.

**Every transition:**
- is checked on the server (role, current state, guard);
- is conditional on `{state, version}`, so a concurrent change fails with **409 STALE_STATE**;
- writes a `workflowEvents` row and an `auditLogs` row in the same transaction.

## API

All routes are under `/api` and return `{ success, data }` or `{ success: false, error: { code, message, details } }`.
Write routes marked "idem" accept `Idempotency-Key`. A retry with the same key gets the stored response, with the `Idempotent-Replay: true` header.

| Method and path | Who | Notes |
|---|---|---|
| `POST /onboarding`, `GET /onboarding/me` | farmer | Application, step status (`complete`, `missing[]`), `nextStep`, farms, certificate, history, and the form definition |
| `PATCH /onboarding/:id/steps/:step?mode=draft\|complete` | farmer | `draft` stores partial answers; `complete` validates required fields plus domain checks (a farm with a photo). 409 `NOT_EDITABLE` while under review |
| `POST /onboarding/:id/submit` | farmer, idem | Body `{expectedVersion?}`. 422 `INCOMPLETE_APPLICATION` lists the missing steps |
| `POST /onboarding/:id/withdraw` | farmer, idem | |
| `POST /onboarding/farms/:id/resubmit` | farmer, idem | After "action required" or rejection |
| `PUT /certificates/organic`, `DELETE /certificates/organic` | farmer | Same rules as the wizard's certification step |
| `GET /verification/cases?status&type&mine&page&limit` | admin | Queue, oldest first |
| `GET /verification/cases/:id` | admin | Details, available actions, history |
| `POST /verification/cases/:id/assign` | admin | Body `{force?}`. 409 `CASE_ASSIGNED` when someone else holds it |
| `POST /verification/cases/:id/decision` | admin, idem | Body `{action, reason?, expectedVersion?}` |
| `GET /documents/config`, `POST /documents/sign`, `POST /documents` | signed in | Private upload, then verified registration (Cloudinary response signature, folder, format, size up to 10 MB) |
| `GET /documents/:id/view` \| `/url` | owner or admin | Short-lived signed link (10 min) |
| `POST /admin/farmers/:id/verification` | admin | **Unchanged contract.** Mapped onto the workflows (see `legacyDecision`) |

## Data

**New collections:**
- `onboardingApplications`: one per farmer, with steps stored as a map, `workflow`, `reference` and `submissions`
- `verificationCases`: one per subject; reopened on resubmission
- `certificates`
- `documents`: metadata only, never overwritten; replacements use `supersedes`
- `workflowEvents`
- `auditLogs`
- `idempotencyKeys`: 24 h TTL

**Changed collections:**
- `farms.workflow`: verification state
- `farmers.onboardingState`: mirror used by discovery
- `farmers.profileStatus`: now defaults to `unsubmitted`, so empty profiles never reach the queue
- `farmers.profileStatus` and `farmers.organicCertification`: derived mirrors kept in sync for existing screens

**Migration:** `npm run migrate:workflows`. It is idempotent: verified farmers become ACTIVE, pending ones become SUBMITTED with open cases, and certificates map across. On the dev database it migrated 38 farmers, 37 farms and 14 certificates.

## Fixed problems from the audit

1. Unverified farmers no longer sell. The rule lives in `visibility.ts` and is applied in discovery, product pages, farmer profiles and checkout. The algorithm checker applies it independently.
2. Empty profiles no longer reach the queue.
3. Rejection is no longer a dead end: the farmer can edit and resubmit.
4. Certificate fixes:
   - a change to the validity date goes back to review;
   - a certificate can be removed;
   - expiry is automatic;
   - documents can be uploaded privately.
5. Concurrent decisions are detected, and every decision has history with the reason.
6. The self-declared `certified-organic` practice is no longer shown publicly without a verified certificate.
7. Client fixes: the farm radius slider now goes up to 50 km (it was 30), and clearing the certificate number removes the certificate.

## Extending (another marketplace)

- **Change the questions:** edit `farmerOnboardingForm` and bump its `version`. Existing applications keep their `formVersion`.
- **New subject to verify** (for example a vehicle for delivery partners):
  1. define a workflow with `defineWorkflow`;
  2. add `workflow: workflowField(def)` to its schema;
  3. call `registerSubject({ type, workflow, model, describe, afterDecision })`;
  4. call `openCase()` when it is submitted.
- **New onboarding program:** call `registerProgram({ id, form, workflow, editableStates, checkStep, onSubmitted, afterTransition })`.
- **Storage:** replace the `storage` adapter in `core/evidence` (three functions) to use S3 or MinIO.

## Known limitations (carried into later phases)

- The **admin UI** still uses the existing verification page (as requested). Per-farm decisions, request for information, claiming, history and identity documents are available in the API but not yet on screen. This is Phase 4.
- **Verify profile** on the existing page also approves every farm awaiting review. Separate farm decisions need the Phase 4 queue.
- **Without a replica set** (local standalone MongoDB), multi-step changes are not atomic. Production uses replica set `rs0`.
- **Notifications** are not implemented: farmers see decisions on their dashboard but are not emailed or texted (Phase 6, outbox).
- **OTP/SMS:** phone verification is still password-based; the integration point is planned.
- **Private uploads:** this server has no Cloudinary keys configured, so documents fall back to https links. The signed private-upload path was written to Cloudinary's documented signing rules but has **not been exercised against a live Cloudinary account**.
- **Frontend end-to-end tests** (Playwright) are not set up yet (Phase 5). The wizard was checked by hand in the browser.
