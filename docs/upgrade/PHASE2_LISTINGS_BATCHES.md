# Phase 2: Listings and Harvest Batches

Status: implemented and tested.
- Server: 160/160 tests, 10 of them new.
- Client: 23/23 tests and a clean build.
- The algorithm checker passes after migrating the dev database, with the same score and distance check counts as before, so customers see the same listings.
- The flow was checked in the browser.

## Model

```
Product (catalogue: "Tomato")
  └── Listing  (inventory collection: the farmer's offer — price, unit, stock, photos; one per farm × product)
        └── ProductBatch  (productBatches: one harvest / processing run — dates, quantity, storage, organic claim, quality state)
              └── order items record the batch sold (batch, batchCode) → traceability
```

- **Multiple batches per listing.** Each batch has its own quality history in `workflowEvents`.
- **The listing sells the freshest approved, in-date batch.** That batch's dates and organic claim are copied onto the listing. This is why the freshness score, the sellable rule, $geoNear discovery and checkout are **unchanged**.
- **Stock is still one number on the listing,** reserved atomically by checkout. A batch's quantity is added to stock once, when the batch is first approved; a rejected lot never reaches stock. Allocating each sale to a specific batch (first in, first out) is not done yet. Each order line records the batch that was *on sale* when the order was placed.

## State machines

**Listing:**
- Main path: DRAFT → SUBMITTED → VALIDATING → QUALITY_REVIEW → APPROVED → PUBLISHED
- Branches: ACTION_REQUIRED, REJECTED, PAUSED, EXPIRED, ARCHIVED (with restore back to DRAFT)
- `isActive` mirrors `PUBLISHED`, in the same update, for the existing indexes and queries.
- VALIDATING runs automated checks: product still in the catalogue, farm, price, packet weight, at least one usable batch. If they fail, the listing goes to ACTION_REQUIRED with the list of problems.
- `requalify`: the batch on sale needs a new check and no other approved batch can replace it, so the listing goes back to QUALITY_REVIEW and is hidden.
- `expire`: no batch is in date any more. A new harvest brings the listing back.

**Batch quality:**
- Main path: NOT_INSPECTED → SUBMITTED → UNDER_REVIEW → APPROVED
- Other states: REJECTED, REINSPECTION_REQUIRED, EXPIRED (set by the hourly `expire-batches` job)

## Quality policy (configurable)

`QUALITY_REVIEW_CATEGORIES` in `.env` (comma-separated categories, or `all`):

| Mode | When | What happens |
|---|---|---|
| `self` (default) | Category not listed | The farmer's declaration is approved automatically once the checks pass: dates, shelf life, and an organic claim only with a verified certificate. |
| `review` | Category listed | A review case opens in `/api/verification/cases?type=batch`. The listing stays hidden until an admin approves a batch. Rejection needs a reason. |

Phase 3 adds a third mode: geo-tagged inspections with checklists.

**Revalidation** (`REVALIDATION` in `modules/listings/definitions.ts`):
- Changing `harvestDate`, `processedDate`, `expiryDate` or `organicClaim` on an APPROVED batch moves it to REINSPECTION_REQUIRED and then resubmits it.
- So does raising its quantity by more than 50%.
- Non-critical edits (storage, notes, a lower quantity) are just recorded in the audit log.

**Organic:**
- `organicClaim` now defaults to **false**.
- It can be set only by a farmer whose certificate is verified (400 otherwise).
- The migration removed the claim from existing listings without a verified certificate: 7 in the dev database.

## API

| Method and path | Notes |
|---|---|
| `POST /api/listings` | Save a draft (offer only; never shown) |
| `GET /api/listings/:id` | State, reason, available actions, batches (with `sellableUntil` and `onSale`), history |
| `POST /api/listings/:id/{submit,publish,pause,archive,restore}` | idem. `publish` needs an approved in-date batch and an open farm |
| `POST /api/batches` | idem. `{listing, harvestDate \| processedDate+expiryDate, quantity, addToStock?, storage?, notes?, organicClaim?}` |
| `GET /api/batches/:id`, `PATCH /api/batches/:id` | Edits follow the revalidation rules |
| `GET /api/inventory/mine?status=draft\|review\|attention\|expired` | New workflow filters |
| `POST /api/inventory`, `PUT /api/inventory/:id` | **Unchanged contract.** See below. |

How the existing endpoints map onto the new model:
- **Create:** the dates in the request become the first batch, which goes through the same flow.
- **Edit:** new dates mean a new harvest, so a new batch is created. `isActive` maps to publish or pause.
- **Pausing a farm** pauses its listings through the workflow.

The public listing page now includes `batchCode`. Order items store `batch` and `batchCode`.

## Frontend

- **Add product:**
  - photos (the input existed in the form but was never shown);
  - organic switch only for verified farmers, with an explanation otherwise;
  - "Put on sale when approved";
  - **Save as draft**.
- **Edit product:**
  - a status panel with the next action and buttons (Pause, Publish, Submit, Archive, Restore);
  - a **Harvest batches** panel to record a harvest and correct one (with a warning when the correction triggers a new check);
  - history;
  - the offer form (price, stock, photos).
- **Products list:** workflow badges; filters for Needs attention, In quality check, Drafts and Expired.
- **Dashboard:**
  - counts for listings that need attention and listings in a quality check;
  - **harvests leaving sale within 2 days**.
- **Customer product page:** shows the harvest batch code.

**Bug fixed (it existed before Phase 2):** saving the edit form re-sent the stock number loaded when the page opened. Any sale or restock made in between was silently overwritten. The form now sends only the fields the farmer changed, and refreshes itself when it has no unsaved edits. This was checked in the browser: a price-only save sends `{"price":48}`.

## Migration

`npm run migrate:workflows` now also runs `migrateListings`, which is idempotent:
- each existing listing's harvest becomes its first batch;
- listings on sale become PUBLISHED, paused ones PAUSED, and those past their date EXPIRED.

On the dev database: 124 listings, of which 83 are on sale, 1 paused and 40 expired; the organic claim was removed from 7.

## Limitations

- Sales are not allocated to individual batches. A batch's remaining quantity is not tracked; listing stock is the authority.
- Admin batch review is available in the API, but there is no screen yet. That screen is Phase 4, as agreed for the admin panel.
- Batch photos and inspection evidence are Phase 3.
- Browser end-to-end tests are Phase 5. This flow was checked by hand.
