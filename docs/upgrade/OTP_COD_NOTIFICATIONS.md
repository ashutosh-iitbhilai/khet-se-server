# OTP Login, Cash on Delivery and Notifications

Status: implemented and tested.
- Server: 176/176 tests (15 for OTP, including 3 for reset by SMS).
- Client: 23/23 tests, typecheck clean.
- Checked in the browser: OTP sign-up as a new customer, the cash-on-delivery checkout, an order whose farmer SMS went through the outbox, the inbox, and "mark all as read".

## 1. OTP login (`src/modules/otp-auth`)

One screen covers both login and sign-up:

```
Mobile number → POST /api/auth/otp/request → 6-digit SMS code
Code          → POST /api/auth/otp/verify
                 ├─ number has an account → signed in (same cookies as password login)
                 └─ new number            → { needsSignup, signupToken } (valid 15 min)
Name + role   → POST /api/auth/otp/signup → account created (customer or farmer), signed in
```

| Rule | Value |
|---|---|
| Code expiry | 5 minutes (`OTP_TTL_MINUTES`) |
| Resend | after 30 seconds |
| Codes per number | 5 per hour |
| Wrong tries per code | 5, then a new code is needed |
| Per IP | 10 code requests and 30 verifications per 15 minutes |
| Storage | only an HMAC of the code; rows deleted after 24 hours |
| New code | replaces any open code for the number |
| Account roles | customer or farmer (admin accounts are never self-registered) |

- Requesting a code says nothing about whether the number has an account.
- If the SMS cannot be sent, no code is created and the user sees "try again".
- Suspended accounts are refused after the code.
- **Forgot password by SMS code:**
  ```
  Mobile number          → POST /api/auth/otp/reset/request → 6-digit code by SMS
  Code + new password    → POST /api/auth/otp/reset → password changed, every other device
                           signed out, open email reset links cancelled, signed in here
  ```
  - Reset codes and login codes are kept apart: one never works for the other.
  - Same limits as login codes. A code goes only to a number with an active account, but the answer is the same either way.
  - The forgot-password page has two tabs, **Code by SMS** (default) and **Email link**. Mobile-only accounts can now reset too.
- Password login, Google sign-in and the email reset link still work. The login page shows two tabs, **Code by SMS** (default) and **Password**.
- **Development:** with `SMS_PROVIDER=log`, no SMS is sent. The code is printed in the API log and shown on the screen (`devCode` in the response, only when `NODE_ENV=development`).
- **Production:** OTP login turns on only with a real SMS provider. Until then `/api/auth/providers` reports `otp: false` and the page shows password login only.

## 2. Cash on delivery only

- `ONLINE_PAYMENTS_ENABLED=false` is the default.
- `GET /api/payments/methods` returns `{ cod: true, online: false }`.
- `POST /api/orders` with `paymentMethod: "online"` is refused with 400 `COD_ONLY`. Without a `paymentMethod`, the order is cash on delivery.
- Checkout shows a single "Cash on delivery" option; the online card appears only if the setting is switched back on.
- The Razorpay code is kept. Its keys still let old online orders reconcile.

## 3. Notifications module (`src/modules/notifications`)

The single place Khet Se talks to people. Other code never builds message text; it reports what happened.

```
order service ──orderPlaced / orderGroupChanged──┐
workflow engine ──onTransition hook (same txn)───┤
                                                 ▼
                    notify(user, template, vars) ──► inbox row (always)
                                                 └─► outbox rows: SMS / email (per template)
                                                         │
                         dispatch-notifications job (every 15 s): send → sent
                                                         └─ failure → retry after 1, 5, 15, 60 min
                                                            → failed after 5 tries (admin view)
```

| File | Role |
|---|---|
| `models.ts` | `notifications` (inbox, kept 180 days) and `notificationOutbox` (kept 30 days) |
| `templates.ts` | Every message: title, body, link, and whether it also goes by SMS or email |
| `service.ts` | `notify`, inbox reads, `dispatchOutbox`, `outboxHealth`, `sendOtp` |
| `events.ts` | Maps order and workflow events to templates and recipients |
| `sms.ts` | SMS providers: `log`, `msg91` (DLT flow templates) |
| `routes.ts` | `/api/notifications` |

**Who hears what:**

| Event | Customer | Farmer | SMS |
|---|---|---|---|
| Order placed | Receipt (pay cash at delivery) | New order, with an accept-by time | Farmer |
| Accepted, packed, delivered | Yes | No | No |
| Out for delivery | Yes, with the delivery code and cash amount | No | Customer |
| Rejected or cancelled | Yes (unless they did it) | Yes (unless they did it) | No |
| Application approved | n/a | Yes | Yes, plus email |
| Info requested, rejected, suspended | n/a | Yes | Email |
| Farm, certificate, listing or batch decisions | n/a | Yes | Some by email |

- People are never notified of their own actions.
- Each event carries a dedupe key, so processing an event twice sends nothing twice.
- Workflow notifications are written inside the decision's transaction: a decision that rolls back leaves no message.
- Order notifications are written just after the order commits, and never slow down or fail the order.
- The dispatcher claims each row with an atomic update, so several API instances never send the same message twice.

**API (any signed-in user, own inbox only):**

| Method and path | Notes |
|---|---|
| `GET /api/notifications?page&limit&unread=true` | `meta.unread` is the unread total |
| `GET /api/notifications/unread-count` | Polled every minute by the bell |
| `POST /api/notifications/:id/read` | 404 for someone else's notification |
| `POST /api/notifications/read-all` | |
| `GET /api/notifications/outbox` | Admin only: counts per channel and status, and the latest failures (masked numbers) |

**Frontend:**
- A bell with the unread count in the shop header and every dashboard top bar.
- A "Notifications" item in the dashboard sidebars and a tab in the customer account.
- Pages: `/account/notifications`, `/farmer/notifications` and `/admin/notifications`. Each page lists notifications newest first, can show unread only, has "Mark all as read", and opens the linked page when a notification is clicked.
- Any order, admin or verification action refreshes the bell.

## 4. Setting up SMS (production)

1. Create an MSG91 account and register the sender ID and templates on DLT.
2. Register the OTP template with a variable named `otp`, for example: `##otp## is your Khet Se login code. It expires in 5 minutes. Do not share it with anyone.`
3. Optional order templates, whose variables match the template's variables (`templates.ts`):
   - `order_new_farmer`: orderNumber, items, amount, acceptBy
   - `order_out_for_delivery`: farmName, amount, code
   - `application_approved`
4. Set `SMS_PROVIDER=msg91`, `MSG91_AUTH_KEY`, `MSG91_OTP_TEMPLATE_ID`, and `MSG91_TEMPLATES=order_new_farmer:<id>,order_out_for_delivery:<id>`.

An event without a template sends no SMS; it still appears in the in-app inbox.

**Not yet verified:** a real MSG91 send, which needs the account and DLT approval. The provider's HTTP call follows MSG91's v5 flow API.

## 5. Limitations

- Admins receive "Delivery needed" messages when a farmer asks Khet Se to deliver (see ADMIN_DELIVERIES.md).
- Users cannot turn SMS off yet.
