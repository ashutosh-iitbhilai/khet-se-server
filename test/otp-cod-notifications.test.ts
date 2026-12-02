/**
 * OTP login, sign-up and password reset by email code, cash-on-delivery only, and the notifications module
 * (inbox, outbox dispatch with retries, workflow and order events).
 */
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { addListing, app, auth, createAdmin, createCustomer, createFarm, eastKm, http, placeOrder, registerUser, submitApplication, uniquePhone, useDatabase } from './helpers';
import { testSmsOutbox, dispatchOutbox, OutboxMessage, Notification } from '../src/modules/notifications';
import { OtpChallenge } from '../src/modules/otp-auth';
import * as sms from '../src/modules/notifications/sms';
import { testOutbox } from '../src/services/email.service';
import { env } from '../src/config/env';

useDatabase();

/** The latest code emailed to an address. */
const codeFor = (email: string) => {
  const m = [...testOutbox].reverse().find((e) => e.to === email && /code$/.test(e.subject));
  return m?.text.match(/^(\d{6}) is your/)?.[1];
};
const uniqueEmail = () => `otp-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@test.khetse`;
const masked = (email: string) => `${email.slice(0, 2)}•••@${email.split('@')[1]}`;
const requestCode = (email: string) => http().post('/api/auth/otp/request').send({ email });
const verify = (email: string, code: string) => http().post('/api/auth/otp/verify').send({ email, code });

/** Order notifications are written just after the response; wait for them. */
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}
const inboxOf = async (token: string) => (await http().get('/api/notifications').set(auth(token))).body;

describe('OTP login by email', () => {
  it('signs up a new address with a code, then logs it in with the next code', async () => {
    const email = uniqueEmail();
    const sent = await requestCode(email.toUpperCase()).expect(200);
    expect(sent.body.data).toMatchObject({ sentTo: masked(email), length: 6, resendInSeconds: 30 });
    const code = codeFor(email)!;
    expect(code).toMatch(/^\d{6}$/);
    expect([...testOutbox].reverse().find((e) => e.to === email)?.html).toContain(code);
    // Only a hash is stored.
    const stored = await OtpChallenge.findOne({ email }).lean();
    expect(JSON.stringify(stored)).not.toContain(code);

    const v = await verify(email, code).expect(200);
    expect(v.body.data).toMatchObject({ needsSignup: true, email });
    expect(v.headers['set-cookie']).toBeUndefined(); // not signed in yet

    const phone = uniquePhone();
    const s = await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Ramesh Sahu', role: 'farmer', phone }).expect(201);
    expect(s.body.data.user).toMatchObject({ email, phone, role: 'farmer', name: 'Ramesh Sahu' });
    expect(String(s.headers['set-cookie'])).toContain('HttpOnly');
    // A farmer account gets its onboarding started, like password sign-up.
    expect((await http().get('/api/onboarding/me').set(auth(s.body.data.token))).status).toBe(200);
    // The sign-up token works once.
    expect((await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Again', role: 'customer' })).body.error.code).toBe('SIGNUP_EXPIRED');

    // Next time: same address, straight in.
    await OtpChallenge.collection.updateMany({ email }, { $set: { createdAt: new Date(Date.now() - 60_000) } }); // past the resend wait
    await requestCode(email).expect(200);
    const login = await verify(email, codeFor(email)!).expect(200);
    expect(login.body.data.user).toMatchObject({ email, role: 'farmer' });
    expect(login.body.data.token).toBeTruthy();
  });

  it('signs up without a mobile number', async () => {
    const email = uniqueEmail();
    await requestCode(email).expect(200);
    const v = await verify(email, codeFor(email)!).expect(200);
    const s = await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Sunita', role: 'customer', phone: '' }).expect(201);
    expect(s.body.data.user.email).toBe(email);
    expect(s.body.data.user.phone).toBeUndefined();
  });

  it('logs in an existing password account and never accepts a code twice', async () => {
    const u = await registerUser('customer');
    await requestCode(u.email).expect(200);
    const code = codeFor(u.email)!;
    expect((await verify(u.email, code).expect(200)).body.data.user.id).toBe(u.user.id);
    expect((await verify(u.email, code)).body.error.code).toBe('OTP_EXPIRED');
  });

  it('limits resends, wrong guesses and codes per hour', async () => {
    const email = uniqueEmail();
    await requestCode(email).expect(200);
    const tooSoon = await requestCode(email);
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.error.code).toBe('OTP_TOO_SOON');

    const right = codeFor(email)!;
    const wrong = right === '000000' ? '111111' : '000000';
    const first = await verify(email, wrong);
    expect(first.body.error).toMatchObject({ code: 'OTP_INVALID', message: 'Wrong code. 4 tries left.' });
    for (let i = 0; i < 4; i++) await verify(email, wrong);
    // Locked: even the right code no longer works.
    expect((await verify(email, right)).body.error.code).toMatch(/OTP_(LOCKED|EXPIRED)/);

    // At most 5 codes an hour per address.
    await OtpChallenge.collection.updateMany({ email }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    for (let i = 0; i < 4; i++) {
      await OtpChallenge.collection.insertOne({ email, purpose: 'login', codeHash: 'x', expiresAt: new Date(), attempts: 0, consumedAt: new Date(), createdAt: new Date(Date.now() - 120_000) });
    }
    expect((await requestCode(email)).body.error.code).toBe('OTP_LIMIT');
  });

  it('accepts a late-arriving earlier code, once, and never an expired one', async () => {
    let email = uniqueEmail();
    const ask = async () => {
      // Move earlier codes back a minute (past the resend wait), keeping their order.
      await OtpChallenge.collection.updateMany({ email }, [{ $set: { createdAt: { $subtract: ['$createdAt', 60_000] } } }]);
      await requestCode(email).expect(200);
      return codeFor(email)!;
    };
    const first = await ask();
    const second = await ask();
    // The first email arrives late: its code still works, and then neither code works again.
    await verify(email, first).expect(200);
    if (first !== second) expect((await verify(email, second)).body.error.code).toBe('OTP_EXPIRED');

    // Only the newest three codes count.
    email = uniqueEmail();
    const codes = [await ask(), await ask(), await ask(), await ask()];
    if (!codes.slice(1).includes(codes[0]!)) expect((await verify(email, codes[0]!)).body.error.code).toBe('OTP_INVALID');
    await OtpChallenge.updateMany({ email }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await verify(email, codes[3]!)).body.error.code).toBe('OTP_EXPIRED');
  });

  it('does not reset the wrong-code limit when a new code is requested', async () => {
    const email = uniqueEmail();
    await requestCode(email).expect(200);
    const wrong = (c: string) => (c === '000000' ? '111111' : '000000');
    const first = codeFor(email)!;
    for (let i = 0; i < 4; i++) await verify(email, wrong(first));
    await OtpChallenge.collection.updateMany({ email }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    await requestCode(email).expect(200);
    // The earlier code already used 4 of 5 tries: one more wrong guess locks both.
    expect((await verify(email, wrong(codeFor(email)!) === wrong(first) ? '222222' : wrong(first))).body.error.code).toBe('OTP_LOCKED');
  });

  it('refuses suspended accounts, admin sign-up and mobile numbers, and reports OTP as available', async () => {
    expect((await http().get('/api/auth/providers')).body.data.otp).toBe(true);
    const { User } = await import('../src/models/User');
    const u = await registerUser('customer');
    await User.updateOne({ _id: u.user.id }, { $set: { status: 'suspended' } });
    await requestCode(u.email).expect(200);
    expect((await verify(u.email, codeFor(u.email)!)).status).toBe(403);
    expect((await http().post('/api/auth/otp/signup').send({ signupToken: 'x'.repeat(40), name: 'Boss', role: 'admin' })).status).toBe(400);
    // Codes go to email only.
    expect((await http().post('/api/auth/otp/request').send({ phone: uniquePhone() })).status).toBe(400);
  });

  it('does not create a code when the email cannot be sent', async () => {
    const email = uniqueEmail();
    const was = { provider: env.EMAIL_PROVIDER, key: env.EMAIL_API_KEY };
    Object.assign(env, { EMAIL_PROVIDER: 'resend', EMAIL_API_KEY: 'test-key' });
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('provider down'));
    try {
      const res = await requestCode(email);
      expect(res.status).toBe(502);
    } finally {
      spy.mockRestore();
      Object.assign(env, { EMAIL_PROVIDER: was.provider, EMAIL_API_KEY: was.key });
    }
    expect(await OtpChallenge.countDocuments({ email })).toBe(0);
  });
});

describe('cash on delivery only', () => {
  let listing: string;
  let customer: Awaited<ReturnType<typeof createCustomer>>;
  beforeAll(async () => {
    const farm = await createFarm({ lng: eastKm(2) });
    listing = await addListing(farm.token, 'tomato', { price: 50, quantityAvailable: 100 });
    customer = await createCustomer();
  });

  it('offers only cash on delivery and refuses online payment', async () => {
    expect((await http().get('/api/payments/methods')).body.data).toEqual({ cod: true, online: false });
    const res = await placeOrder(customer.token, customer.addressId, [{ listing, quantity: 1 }], { paymentMethod: 'online' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('COD_ONLY');
  });

  it('treats an order without a payment method as cash on delivery', async () => {
    const q = (await http().post('/api/orders/quote').send({ items: [{ listing, quantity: 1 }], location: { lng: 81.6296, lat: 21.2514 } })).body.data;
    const res = await http()
      .post('/api/orders')
      .set({ ...auth(customer.token), 'Idempotency-Key': `cod-default-${Date.now()}` })
      .send({ items: [{ listing, quantity: 1 }], addressId: customer.addressId, expectedTotal: q.grandTotal })
      .expect(201);
    expect(res.body.data.order).toMatchObject({ paymentMethod: 'cod', paymentStatus: 'cod_pending' });
  });
});

describe('development code on screen', () => {
  it('shows the code only in development with the log provider', async () => {
    expect((await requestCode(uniqueEmail()).expect(200)).body.data.devCode).toBeUndefined();
    const before = env.NODE_ENV;
    const other = uniqueEmail();
    (env as { NODE_ENV: string }).NODE_ENV = 'development';
    try {
      const shown = (await requestCode(other).expect(200)).body.data.devCode;
      expect(shown).toMatch(/^\d{6}$/);
      (env as { NODE_ENV: string }).NODE_ENV = before;
      // The code on screen is the real code.
      expect((await verify(other, shown)).body.data.needsSignup).toBe(true);
    } finally {
      (env as { NODE_ENV: string }).NODE_ENV = before;
    }
  });
});

describe('forgot password by email code', () => {
  const resetRequest = (email: string) => http().post('/api/auth/otp/reset/request').send({ email });
  const reset = (email: string, code: string, password: string) => http().post('/api/auth/otp/reset').send({ email, code, password });
  const login = (identifier: string, password: string) => http().post('/api/auth/login').send({ identifier, password });

  it('sets a new password, ends old sessions and signs the person in', async () => {
    const u = await registerUser('customer');
    const device = request.agent(app);
    await device.post('/api/auth/login').send({ identifier: u.email, password: 'pass1234' }).expect(200);
    const sent = await resetRequest(u.email).expect(200);
    expect(sent.body.data).toMatchObject({ sentTo: masked(u.email), length: 6, resendInSeconds: 30 });
    const m = [...testOutbox].reverse().find((e) => e.to === u.email);
    expect(m?.subject).toContain('password reset code');
    const code = codeFor(u.email)!;

    // Too-weak passwords are refused before the code is used.
    expect((await reset(u.email, code, 'short')).status).toBe(400);
    const r = await reset(u.email, code, 'newpass987').expect(200);
    expect(r.body.data.user.id).toBe(u.user.id);
    // The old session is ended and the old password no longer works (by email or mobile).
    await device.post('/api/auth/refresh').expect(401);
    expect((await login(u.email, 'pass1234')).status).toBe(401);
    expect((await login(u.phone, 'newpass987')).status).toBe(200);
    // The code works once.
    expect((await reset(u.email, code, 'another987')).body.error.code).toBe('OTP_EXPIRED');
  });

  it('keeps login codes and reset codes apart', async () => {
    const u = await registerUser('farmer');
    await requestCode(u.email).expect(200);
    const loginCode = codeFor(u.email)!;
    expect((await reset(u.email, loginCode, 'newpass987')).body.error.code).toBe('OTP_EXPIRED');

    await OtpChallenge.collection.updateMany({ email: u.email }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    await resetRequest(u.email).expect(200);
    const resetCode = codeFor(u.email)!;
    // The login code is still open (codes of each kind are separate), so the reset code is just wrong here.
    expect((await verify(u.email, resetCode)).body.error.code).toMatch(/OTP_(INVALID|EXPIRED)/);
    expect((await login(u.email, 'pass1234')).status).toBe(200);
  });

  it('answers the same for unknown addresses, sends nothing, and limits wrong codes', async () => {
    const unknown = uniqueEmail();
    const before = testOutbox.length;
    const r = await resetRequest(unknown).expect(200);
    expect(r.body.data.sentTo).toBe(masked(unknown));
    expect(testOutbox.length).toBe(before);
    expect((await reset(unknown, '123456', 'newpass987')).status).toBe(400);
    // Resend limit applies to unknown addresses too.
    expect((await resetRequest(unknown)).body.error.code).toBe('OTP_TOO_SOON');

    const u = await registerUser('customer');
    await resetRequest(u.email).expect(200);
    const right = codeFor(u.email)!;
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect((await reset(u.email, wrong, 'newpass987')).body.error.code).toBe('OTP_INVALID');
    expect((await reset(u.email, wrong, 'newpass987')).body.error.code).toBe('OTP_LOCKED');
    expect((await reset(u.email, right, 'newpass987')).status).toBe(400);
    expect((await login(u.email, 'pass1234')).status).toBe(200);
  });
});

describe('notifications', () => {
  it('tells farmer and customer about an order at each step, with an SMS where it matters', async () => {
    const farm = await createFarm({ lng: eastKm(3) });
    const listing = await addListing(farm.token, 'onion', { price: 30, quantityAvailable: 100 });
    const c = await createCustomer();
    const placed = await placeOrder(c.token, c.addressId, [{ listing, quantity: 2 }]);
    expect(placed.status).toBe(201);
    const order = placed.body.data.order;

    const customerBox = await waitFor(async () => {
      const b = await inboxOf(c.token);
      return b.data.length ? b : null;
    });
    expect(customerBox.data[0]).toMatchObject({ type: 'order_placed', link: `/account/orders/${order.id}` });
    expect(customerBox.data[0].body).toContain('cash at delivery');
    const farmerBox = await waitFor(async () => {
      const b = await inboxOf(farm.token);
      return b.data.some((n: { type: string }) => n.type === 'order_new_farmer') ? b : null;
    });
    expect(farmerBox.data[0].title).toBe(`New order ${order.orderNumber}`);
    // The SMS row is written just after the inbox row.
    await waitFor(() => OutboxMessage.exists({ template: 'order_new_farmer', channel: 'sms', 'vars.orderId': order.id }));
    expect(await OutboxMessage.countDocuments({ template: 'order_new_farmer', channel: 'sms', status: 'pending', 'vars.orderId': order.id })).toBe(1);

    const put = (status: string) => http().put(`/api/orders/${order.id}/status`).set(auth(farm.token)).send({ groupId: order.groups[0]._id, status });
    await put('accepted').expect(200);
    await put('out_for_delivery').expect(200);
    const onTheWay = await waitFor(() => Notification.findOne({ type: 'order_out_for_delivery', link: `/account/orders/${order.id}` }).lean());
    expect(onTheWay.body).toMatch(/Share code \d{4}/);
    await waitFor(() => Notification.exists({ type: 'order_accepted', link: `/account/orders/${order.id}` }));

    // The dispatcher sends due texts and marks them sent.
    testSmsOutbox.length = 0;
    const r = await dispatchOutbox();
    expect(r.sent).toBeGreaterThanOrEqual(2);
    expect(testSmsOutbox.map((s) => s.template)).toEqual(expect.arrayContaining(['order_new_farmer', 'order_out_for_delivery']));
    expect(await OutboxMessage.countDocuments({ template: 'order_out_for_delivery', status: 'sent' })).toBe(1);

    // Unread count, mark one read, mark all read.
    const count = (await http().get('/api/notifications/unread-count').set(auth(c.token))).body.data.unread;
    expect(count).toBe(3);
    const first = (await inboxOf(c.token)).data[0];
    await http().post(`/api/notifications/${first.id}/read`).set(auth(c.token)).expect(200);
    expect((await http().get('/api/notifications/unread-count').set(auth(c.token))).body.data.unread).toBe(2);
    expect((await http().post('/api/notifications/read-all').set(auth(c.token)).expect(200)).body.data.updated).toBe(2);
    // Nobody can read someone else's notification.
    expect((await http().post(`/api/notifications/${first.id}/read`).set(auth(farm.token))).status).toBe(404);
  });

  it('retries a failing SMS with backoff and gives up after 5 tries', async () => {
    await OutboxMessage.updateMany({ status: 'pending' }, { $set: { status: 'skipped' } });
    const m = await OutboxMessage.create({ channel: 'sms', to: '9876500000', template: 'order_new_farmer', vars: {}, text: 'x' });
    const spy = vi.spyOn(sms.smsTransport, 'send').mockRejectedValue(new Error('provider down'));
    for (let i = 1; i <= 5; i++) {
      await OutboxMessage.updateOne({ _id: m._id }, { $set: { nextAttemptAt: new Date(0) } });
      await dispatchOutbox();
      const now = await OutboxMessage.findById(m._id).lean();
      expect(now!.attempts).toBe(i);
      expect(now!.status).toBe(i < 5 ? 'pending' : 'failed');
      if (i < 5) expect(now!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
    }
    spy.mockRestore();
    const admin = await createAdmin();
    const health = (await http().get('/api/notifications/outbox').set(auth(admin.token))).body.data;
    expect(health.failures[0]).toMatchObject({ template: 'order_new_farmer', to: '•••••••000', attempts: 5, error: 'provider down' });
  });

  it('tells a farmer when their application is approved, once, through the workflow hook', async () => {
    const admin = await createAdmin();
    const f = await createFarm({ approved: false });
    const appId = await submitApplication(f.token);
    const cases = async (type: string, id: string) =>
      ((await http().get(`/api/verification/cases?type=${type}&limit=50`).set(auth(admin.token))).body.data as { id: string; subject: { id: string } }[]).find(
        (x) => x.subject.id === id,
      )!;
    await http().post(`/api/verification/cases/${(await cases('onboardingApplication', appId)).id}/decision`).set(auth(admin.token)).send({ action: 'approve' }).expect(200);
    await http().post(`/api/verification/cases/${(await cases('farm', f.farmId)).id}/decision`).set(auth(admin.token)).send({ action: 'approve' }).expect(200);

    const types = (await inboxOf(f.token)).data.map((n: { type: string }) => n.type);
    expect(types.filter((t: string) => t === 'application_approved')).toHaveLength(1);
    expect(types).toContain('farm_approved');
    // The farmer's own actions (submitting) never notify them.
    expect(types).not.toContain('application_info_requested');
  });

  it('needs a login to read an inbox, and only admins see the outbox', async () => {
    expect((await http().get('/api/notifications')).status).toBe(401);
    const c = await registerUser('customer');
    expect((await http().get('/api/notifications/outbox').set(auth(c.token))).status).toBe(403);
  });
});
