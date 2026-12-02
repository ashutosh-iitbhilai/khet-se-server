# Farmer Flow

From sign-up to selling, and the rules that keep one person to one account.

## 1. Get an account

Choose one of these:

| Way | Where | Needs |
|---|---|---|
| Sign up with a password | `/register` → "I am a farmer" | Name, **email**, **mobile**, password |
| Code by email | `/login` → Code by email → new email | Name, role "Sell my produce", mobile (optional) |
| Made by an admin | Admin → People → New account | Name, email, mobile. The farmer logs in with a code by email |
| Already a customer | Account → Profile → **Start selling** | No open orders. The same account becomes a farmer account |
| Admin | Admin sidebar → **Sell (my farm)** | Nothing: an admin account can also sell and shop (its farmer profile is created on first use; it still needs verification). It can't order from its own farm |

A farmer profile and an empty application are created at once. The dashboard then shows the next step.

## 2. Apply for verification

Go to Farmer dashboard → **Verification**. The wizard saves each step and can be resumed.

1. **About you:**
   - bio and years of farming;
   - home address, district, PIN;
   - ID type, last 4 characters of the ID, and a photo of the ID (private).
2. **Your farm:** name, address, map location, delivery radius, photos.
3. **Organic certificate** (optional): number, issuer, dates, document (private).
4. **Submit:** gives an application reference number.

## 3. Admin review

Admin → **Farmer Verification**. The card shows:
- the application, the ID document, farm photos and map, and the certificate;
- **possible duplicate** warnings.

| Decision | Result |
|---|---|
| Verify farmer | Approves the application and the farms waiting for review |
| Ask for info | The farmer sees the question, edits and resubmits |
| Reject | The farmer sees the reason and can correct and resubmit |
| Verify farm / Ask / Reject farm | One farm only; the farmer is unaffected |
| Suspend farmer | A live farmer and all their products leave the marketplace |
| Reinstate / Reopen and verify | From the "Rejected and suspended" tab |

The farmer is told in the app (bell) and, for some decisions, by email.

## 4. Live and selling

- Once the profile and at least one farm are verified, the farmer is **live**.
- **Add Product:**
  - choose the product, price, stock and photos, and the harvest date (a harvest batch);
  - automatic checks then put it **on sale**.
- New harvests are added as batches.
- A batch that expires or is rejected takes its stock off sale.
- Stock edits are refused if orders changed the stock since the page loaded.

## Photo geotag check

- Farm and produce photos keep their original on Cloudinary. The server reads each photo's GPS tag from there, so the browser can't fake it.
- **Take photo** also records the phone's location, used when the photo has no GPS tag. Phone browsers often strip it from camera photos.
- The check is against the farm location, within `PHOTO_GEO_MAX_M` (default 1000 m):

| Photo | Result |
|---|---|
| GPS tag or phone location at the farm | Accepted; customers see "Photo at farm" |
| Taken further away | Product photo refused (`PHOTO_AWAY`): "taken 11.9 km from your farm" |
| No location | Accepted, shown as "location not verified" |

- **Farm photos:**
  - in the farm form, a photo's GPS can set the farm pin ("Use location from photo");
  - a farm photo far from the pin is not refused, but the reviewer gets a warning on the verification card.

## 5. Orders

- **Notifications:** new order, accept-by time.
- **Order steps:** accept or reject → pack → deliver yourself, or "Ask Khet Se to deliver" → cash on delivery.
- **Pausing the farm** takes its products off sale. They stay off until the farmer publishes them again.

## Duplicate and conflict rules

| Case | What happens |
|---|---|
| Second account with the same email (any case or spaces) | Refused: `EMAIL_TAKEN` |
| Second account with the same mobile (`+91`, `0…`, spaces) | Refused: `PHONE_TAKEN` |
| Two sign-ups with the same details at the same moment | One succeeds; the other gets `EMAIL_TAKEN` / `PHONE_TAKEN` |
| Profile changed to someone else's email or mobile | Refused (409) |
| Email can't be removed | Refused (400); it can be changed |
| Customer signs up as a farmer with the same email | Refused, with "Log in and choose Start selling" |
| Customer starts selling with orders still open | Refused: `OPEN_ORDERS` |
| After Start selling | Other devices are signed out; an old login can't place orders |
| Two farms with the same name for one farmer | Refused: `FARM_NAME_TAKEN` |
| Same product listed twice from one farm | Refused: "You already list …" |
| Another farmer's farm within 100 m | Warning on the admin card (not blocked: neighbours exist) |
| Same ID type and last 4 characters as another farmer | Warning on the admin card |

Tests for these rules: `test/duplicates.test.ts`.

## Not covered yet

- A farmer can't shop (decided: only customer → farmer). Admins can do everything: sell, shop and run the admin panel.
- After "Start selling", past customer orders are no longer shown to that account.
- Photos per harvest batch and inspections: Phase 3.
