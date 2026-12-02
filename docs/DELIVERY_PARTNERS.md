# Delivery partners and dispatch

## Accounts

- Sign up at `/register?role=delivery` (email code, mobile number required). The account has role `delivery` and a `DeliveryPartner` profile that is **not approved**.
- An admin approves the partner on **Admin › People › (person) › Approve partner** (`PATCH /api/admin/users/:id/delivery-partner`, audited as `delivery.partner.approved` / `.unapproved`). Accounts an admin creates as "Delivery partner" are approved at once.
- Partners work in `/delivery`: go online, answer offers, pick up, deliver with the customer's code, see earnings and the cash to hand in.
- Admins keep the full list of open deliveries (`/admin/deliveries`) and can take any job when no partner is around.

## Live location

Going online (`PUT /api/delivery/presence { online: true, location }`) needs the phone's location. While online the app sends it (`POST /api/delivery/location`) every 20 s when moving (or after 50 m), and at least every 60 s when standing still. A location older than 3 minutes counts as offline for dispatch.

## Dispatch (`src/services/dispatch.service.ts`)

When a farmer asks Khet Se to deliver:

| Wave | Who | When |
|---|---|---|
| 1 | best 3 partners within 5 km of the farm | at once |
| 2 | next 5 within 10 km | after 45 s, or as soon as everyone offered so far skipped |
| 3 | everyone else within 20 km | 45 s later |
| then | anyone new within 20 km | every 60 s, and the moment a partner comes online nearby |

Eligible: approved, online, location fresh (< 3 min), account active, fewer active jobs than their limit (3), not already offered this job. Ranked by **km to the farm + 1.5 km per delivery they are already carrying**.

Offers stay open until someone takes the job (later waves only add people). Accepting is one atomic update (`status: requested → assigned` only while `partner` is empty and the partner holds an open offer), so exactly one partner wins; the others get `409 TAKEN` and see the offer as "Taken by another partner". A partner who gives a job back before pickup is not offered it again; it goes out at once to partners who haven't seen it.

Partner pay: ₹20 + ₹6 per km farm → customer, at least ₹25 (`DISPATCH.payout`).

All numbers are in `DISPATCH` at the top of the service.

## Deploy

New indexes (partner `lastLocation` 2dsphere, delivery offers): run `npm run db:indexes:prod` after deploying, before partners go online.

Demo partners: `node dist/scripts/seed-region.js --demo-server` adds six approved partners (mobiles 9300000101–106, the demo password).

## Live tracking for the customer (`src/services/tracking.service.ts`)

`GET /api/orders/:id/groups/:groupId/tracking` (the order's customer only) returns where the delivery is:

- **Delivery partner:** their live location from taking the job (stage `to_farm`, distance to the farm) until delivery (stage `to_you`).
- **Farmer delivering themself:** the location their order page shares while the order is out for delivery (`POST /api/orders/:id/groups/:groupId/location`, starts by itself when they tap "I'll deliver it"; stored on the delivery record and cleared when it is delivered or cancelled).

With the distance and a rough arrival time (straight line × 1.3 at 20 km/h). A location older than 3 minutes is shown as "last seen", not live. The customer's order page shows it on a map, refreshed every 10 s.
