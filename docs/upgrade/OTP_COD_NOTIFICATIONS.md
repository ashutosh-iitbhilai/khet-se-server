# OTP Login, Cash on Delivery and Notifications

Status: implemented and tested.
- Server: 181/181 tests (17 for codes by email: login, sign-up and password reset).
- Client: 23/23 tests, typecheck clean.
- Checked in the browser: the login and forgot-password pages, the cash-on-delivery checkout, the inbox, and "mark all as read".

## 1. Login and forgot password with a code by email (`src/modules/otp-auth`)

Codes go by **email** (Resend), not SMS. Mobile numbers are not used for codes.

**Every account has an email** (required in the user model):

| How the account is made | Email | Mobile |
|---|---|---|
| Sign-up with a password (customer or farmer) | Required | Required |
| Sign-up with a code by email | The verified address | Optional |
| Google | The Google address | None |
| Made by an admin (People → New account) | Required | Required |
| Admin (`npm run admin:create`) | Required (`ADMIN_EMAIL`) | Required (`ADMIN_PHONE`) |

The email can be changed in account settings but not removed.

**Accounts made by an admin** (`POST /api/admin/users`, admin only): for farmers or customers who can't sign up themselves. The account has no password; a welcome email tells the person to log in with "Code by email" (or set a password with "Forgot password"). Farmers get their onboarding started. Each creation is in the audit trail (`user.created`). Admin accounts can't be made this way.

One screen covers both login and sign-up:

```
Email                    → POST /api/auth/otp/request → 6-digit code by email
Code                     → POST /api/auth/otp/verify
                            ├─ address has an account → signed in (same cookies as password login)
                            └─ new address            → { needsSignup, signupToken } (valid 15 min)
Name + role (+ mobile)   → POST /api/auth/otp/signup → account created (customer or farmer), signed in
```

The mobile number at sign-up is optional; it is used only for delivery calls and order SMS.

| Rule | Value |
|---|---|
| Code expiry | 10 minutes (`OTP_TTL_MINUTES`) |
| Resend | after 30 seconds |
| Codes per address | 5 per hour |
| Wrong tries per code | 5, then a new code is needed |
| Per IP | 10 code requests and 30 verifications per 15 minutes |
| Storage | only an HMAC of the code; rows deleted after 24 hours |
| New code | earlier unexpired codes keep working (the newest 3), because emails can arrive late; using one closes the others. Wrong tries are shared, so asking again adds no guesses |
| Account roles | customer or farmer (admin accounts are never self-registered) |

- Requesting a code says nothing about whether the address has an account.
- If the email cannot be sent, no code is created and the user sees "try again".
- Suspended accounts are refused after the code.
- **Forgot password:**
  ```
  Email                  → POST /api/auth/otp/reset/request → 6-digit code by email
  Code + new password    → POST /api/auth/otp/reset → password changed, every other device
                           signed out, open email reset links cancelled, signed in here
  ```
  - Reset codes and login codes are kept apart: one never works for the other.
  - Same limits as login codes. A code goes only to an address with an active account, but the answer is the same either way.
- The login page has two tabs, **Code by email** (default) and **Password**. Password login still accepts a mobile number or an email. Google sign-in still works.
- The older email reset link (`/api/auth/forgot-password`) still works for links already sent, and is used when codes are unavailable.
- **Development:** with `EMAIL_PROVIDER=log`, no email is sent. The code is printed in the API log and shown on the screen (`devCode` in the response, only when `NODE_ENV=development`).
- **Production:** codes turn on only with a real email provider. Until then `/api/auth/providers` reports `otp: false` and the pages show password login and the reset link.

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

SMS is used only for order updates (login codes go by email).

1. Create an MSG91 account and register the sender ID and templates on DLT.
2. Order templates, whose variables match the template's variables (`templates.ts`):
   - `order_new_farmer`: orderNumber, items, amount, acceptBy
   - `order_out_for_delivery`: farmName, amount, code
   - `application_approved`
3. Set `SMS_PROVIDER=msg91`, `MSG91_AUTH_KEY`, and `MSG91_TEMPLATES=order_new_farmer:<id>,order_out_for_delivery:<id>`.

An event without a template sends no SMS; it still appears in the in-app inbox.

**Not yet verified:** a real MSG91 send, which needs the account and DLT approval. The provider's HTTP call follows MSG91's v5 flow API.

## 5. Limitations

- Admins receive "Delivery needed" messages when a farmer asks Khet Se to deliver (see ADMIN_DELIVERIES.md).
- Users cannot turn SMS off yet.
