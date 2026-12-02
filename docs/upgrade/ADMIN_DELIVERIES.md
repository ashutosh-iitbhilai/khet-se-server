> **Superseded:** delivery partner accounts are back (role `delivery`, admin approval, live-location dispatch). See `docs/DELIVERY_PARTNERS.md`. The account migration described below was removed and no longer runs.

# Admins Do the Deliveries (Delivery Account Merged into Admin)

Status: implemented and tested.
- Server: 173/173 tests. The delivery tests and the delivery journey were rewritten for admins.
- Client: 23/23 tests, typecheck clean.
- Dev database migrated: 6 delivery accounts became customers, and 9 deliveries they had not picked up went back to the open list.
- Checked in the browser: the admin Deliveries page; taking a delivery and putting it back.

## Accounts now

| Account | Who | Signs up |
|---|---|---|
| Customer | Buys produce | Self (password, OTP or Google) |
| Farmer | Sells produce | Self (password, OTP or Google) |
| Admin | Runs Khet Se **and delivers** | Created by an operator (`npm run admin:create`), never self-registered |

There is no "delivery" account any more:
- sign-up refuses `role: "delivery"` (400);
- `/delivery/*` pages are gone;
- the footer link "Deliver with Khet Se" is removed.

## How a delivery works

```
Farmer accepts order → "Ask Khet Se to deliver"
        → every active admin gets a notification ("Delivery needed: <farm>")
Admin → Deliveries → Open → "Take this delivery"      (atomic: only one admin gets it)
        → the customer sees the admin's name, phone and vehicle
Any admin → "I've picked it up" → customer's 4-digit code → delivered, cash recorded
```

- **Team work.**
  - Any admin can pick up, hand over or put back any Khet Se delivery.
  - The card shows who has it ("You have this delivery" or "With Asha").
  - The order history still records these steps as `delivery`, meaning "done by the Khet Se courier".
- **Open list.**
  - Shows every untaken request: nearest pickup first when the admin has set a base (optional), otherwise by due time.
  - There are no work-area, online/offline or job-limit rules (those were for outside riders).
- **Numbers on the page:**
  - open deliveries;
  - in progress (and how many are yours);
  - delivered today, with the distance;
  - **cash collected today**, for the team and by you.
- **Payouts removed.** Admins are Khet Se staff, so jobs no longer carry a rider payout.
- **Farmers.**
  - "Get a delivery partner" is now "Ask Khet Se to deliver".
  - They can withdraw the request until an admin takes it.

**API.** `/api/delivery/*` endpoints are unchanged in shape and now require the **admin** role:
- `GET /delivery/overview` is team-wide;
- `GET /delivery/jobs?view=active|completed&mine=true`;
- `PUT /delivery/profile` takes `{ vehicle, base | null }`.

## Migration

`npm run migrate:workflows` (also part of every deploy) now runs `migrateDeliveryAccounts`. It is idempotent:
- delivery accounts become **customer** accounts and are signed out everywhere (`revokedReason: role_changed`);
- deliveries they had taken but not picked up go back to the open list;
- deliveries already on the way stay as they are; any admin can finish them.

Demo data (`seed-activity`) now gives demo deliveries to the demo admin. The load test (`workload.ts`) simulates admin couriers.

## Limitations

- Cash collected by an admin is shown, but there is no "cash handed in" record yet.
- There is no separate permission level inside admin: every admin can do everything, including deliveries. A limited "delivery-only admin" could be added later.
