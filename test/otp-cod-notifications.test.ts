/**
 * OTP login and sign-up, cash-on-delivery only, and the notifications module
 * (inbox, outbox dispatch with retries, workflow and order events).
 */
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { addListing, app, auth, createAdmin, createCustomer, createFarm, eastKm, http, placeOrder, registerUser, submitApplication, uniquePhone, useDatabase } from './helpers';
import { testSmsOutbox, dispatchOutbox, OutboxMessage, Notification } from '../src/modules/notifications';
import { OtpChallenge } from '../src/modules/otp-auth';
import * as sms from '../src/modules/notifications/sms';

useDatabase();

const codeFor = (phone: string) => {
  const m = [...testSmsOutbox].reverse().find((s) => s.to === phone && s.template === 'otp');
  return m?.vars.otp;
};
const requestCode = (phone: string) => http().post('/api/auth/otp/request').send({ phone });
const verify = (phone: string, code: string) => http().post('/api/auth/otp/verify').send({ phone, code });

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

describe('OTP login', () => {
  it('signs up a new number with a code, then logs it in with the next code', async () => {
    const phone = uniquePhone();
    const sent = await requestCode(`+91 ${phone}`).expect(200);
    expect(sent.body.data).toMatchObject({ sentTo: `•••••${phone.slice(-5)}`, length: 6, resendInSeconds: 30 });
    const code = codeFor(phone)!;
    expect(code).toMatch(/^\d{6}$/);
    // Only a hash is stored.
    const stored = await OtpChallenge.findOne({ phone }).lean();
    expect(JSON.stringify(stored)).not.toContain(code);

    const v = await verify(phone, code).expect(200);
    expect(v.body.data).toMatchObject({ needsSignup: true, phone });
    expect(v.headers['set-cookie']).toBeUndefined(); // not signed in yet

    const s = await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Ramesh Sahu', role: 'farmer' }).expect(201);
    expect(s.body.data.user).toMatchObject({ phone, role: 'farmer', name: 'Ramesh Sahu' });
    expect(String(s.headers['set-cookie'])).toContain('HttpOnly');
    // A farmer account gets its onboarding started, like password sign-up.
    expect((await http().get('/api/onboarding/me').set(auth(s.body.data.token))).status).toBe(200);
    // The sign-up token works once.
    expect((await http().post('/api/auth/otp/signup').send({ signupToken: v.body.data.signupToken, name: 'Again', role: 'customer' })).body.error.code).toBe('SIGNUP_EXPIRED');

    // Next time: same number, straight in.
    await OtpChallenge.collection.updateMany({ phone }, { $set: { createdAt: new Date(Date.now() - 60_000) } }); // past the resend wait
    await requestCode(phone).expect(200);
    const login = await verify(phone, codeFor(phone)!).expect(200);
    expect(login.body.data.user).toMatchObject({ phone, role: 'farmer' });
    expect(login.body.data.token).toBeTruthy();
  });

  it('logs in an existing password account and never accepts a code twice', async () => {
    const u = await registerUser('customer');
    await requestCode(u.phone).expect(200);
    const code = codeFor(u.phone)!;
    expect((await verify(u.phone, code).expect(200)).body.data.user.id).toBe(u.user.id);
    expect((await verify(u.phone, code)).body.error.code).toBe('OTP_EXPIRED');
  });

  it('limits resends, wrong guesses and codes per hour', async () => {
    const phone = uniquePhone();
    await requestCode(phone).expect(200);
    const tooSoon = await requestCode(phone);
    expect(tooSoon.status).toBe(429);
    expect(tooSoon.body.error.code).toBe('OTP_TOO_SOON');

    const right = codeFor(phone)!;
    const wrong = right === '000000' ? '111111' : '000000';
    const first = await verify(phone, wrong);
    expect(first.body.error).toMatchObject({ code: 'OTP_INVALID', message: 'Wrong code. 4 tries left.' });
    for (let i = 0; i < 4; i++) await verify(phone, wrong);
    // Locked: even the right code no longer works.
    expect((await verify(phone, right)).body.error.code).toMatch(/OTP_(LOCKED|EXPIRED)/);

    // At most 5 codes an hour per number.
    await OtpChallenge.collection.updateMany({ phone }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    for (let i = 0; i < 4; i++) {
      await OtpChallenge.collection.insertOne({ phone, codeHash: 'x', expiresAt: new Date(), attempts: 0, consumedAt: new Date(), createdAt: new Date(Date.now() - 120_000) });
    }
    expect((await requestCode(phone)).body.error.code).toBe('OTP_LIMIT');
  });

  it('expires codes and keeps a new code from reviving an old one', async () => {
    const phone = uniquePhone();
    await requestCode(phone).expect(200);
    const old = codeFor(phone)!;
    await OtpChallenge.collection.updateMany({ phone }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    await requestCode(phone).expect(200);
    const fresh = codeFor(phone)!;
    if (old !== fresh) expect((await verify(phone, old)).body.error.code).toBe('OTP_INVALID');
    await OtpChallenge.updateMany({ phone }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await verify(phone, fresh)).body.error.code).toBe('OTP_EXPIRED');
  });

  it('refuses suspended accounts and admin sign-up, and reports OTP as available', async () => {
    expect((await http().get('/api/auth/providers')).body.data.otp).toBe(true);
    const { User } = await import('../src/models/User');
    const u = await registerUser('customer');
    await User.updateOne({ _id: u.user.id }, { $set: { status: 'suspended' } });
    await requestCode(u.phone).expect(200);
    expect((await verify(u.phone, codeFor(u.phone)!)).status).toBe(403);
    expect((await http().post('/api/auth/otp/signup').send({ signupToken: 'x'.repeat(40), name: 'Boss', role: 'admin' })).status).toBe(400);
  });

  it('does not create a code when the SMS cannot be sent', async () => {
    const phone = uniquePhone();
    const spy = vi.spyOn(sms.smsTransport, 'send').mockRejectedValueOnce(new Error('provider down'));
    const res = await requestCode(phone);
    spy.mockRestore();
    expect(res.status).toBe(502);
    expect(await OtpChallenge.countDocuments({ phone })).toBe(0);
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
    const { env } = await import('../src/config/env');
    const phone = uniquePhone();
    expect((await requestCode(phone).expect(200)).body.data.devCode).toBeUndefined();
    const before = env.NODE_ENV;
    (env as { NODE_ENV: string }).NODE_ENV = 'development';
    try {
      const other = uniquePhone();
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

describe('forgot password by SMS code', () => {
  const resetRequest = (phone: string) => http().post('/api/auth/otp/reset/request').send({ phone });
  const reset = (phone: string, code: string, password: string) => http().post('/api/auth/otp/reset').send({ phone, code, password });
  const login = (phone: string, password: string) => http().post('/api/auth/login').send({ identifier: phone, password });

  it('sets a new password, ends old sessions and signs the person in', async () => {
    const u = await registerUser('customer');
    const device = request.agent(app);
    await device.post('/api/auth/login').send({ identifier: u.phone, password: 'pass1234' }).expect(200);
    const sent = await resetRequest(u.phone).expect(200);
    expect(sent.body.data).toMatchObject({ length: 6, resendInSeconds: 30 });
    const m = [...testSmsOutbox].reverse().find((s) => s.to === u.phone);
    expect(m?.text).toContain('reset your Khet Se password');
    const code = codeFor(u.phone)!;

    // Too-weak passwords are refused before the code is used.
    expect((await reset(u.phone, code, 'short')).status).toBe(400);
    const r = await reset(u.phone, code, 'newpass987').expect(200);
    expect(r.body.data.user.id).toBe(u.user.id);
    // The old session is ended and the old password no longer works.
    await device.post('/api/auth/refresh').expect(401);
    expect((await login(u.phone, 'pass1234')).status).toBe(401);
    expect((await login(u.phone, 'newpass987')).status).toBe(200);
    // The code works once.
    expect((await reset(u.phone, code, 'another987')).body.error.code).toBe('OTP_EXPIRED');
  });

  it('keeps login codes and reset codes apart', async () => {
    const u = await registerUser('farmer');
    await requestCode(u.phone).expect(200);
    const loginCode = codeFor(u.phone)!;
    expect((await reset(u.phone, loginCode, 'newpass987')).body.error.code).toBe('OTP_EXPIRED');

    await OtpChallenge.collection.updateMany({ phone: u.phone }, { $set: { createdAt: new Date(Date.now() - 60_000) } });
    await resetRequest(u.phone).expect(200);
    const resetCode = codeFor(u.phone)!;
    expect((await verify(u.phone, resetCode)).body.error.code).toBe('OTP_EXPIRED');
    expect((await login(u.phone, 'pass1234')).status).toBe(200);
  });

  it('answers the same for unknown numbers, sends nothing, and limits wrong codes', async () => {
    const unknown = uniquePhone();
    const before = testSmsOutbox.length;
    const r = await resetRequest(unknown).expect(200);
    expect(r.body.data.sentTo).toBe(`•••••${unknown.slice(-5)}`);
    expect(testSmsOutbox.length).toBe(before);
    expect((await reset(unknown, '123456', 'newpass987')).status).toBe(400);
    // Resend limit applies to unknown numbers too.
    expect((await resetRequest(unknown)).body.error.code).toBe('OTP_TOO_SOON');

    const u = await registerUser('customer');
    await resetRequest(u.phone).expect(200);
    const right = codeFor(u.phone)!;
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect((await reset(u.phone, wrong, 'newpass987')).body.error.code).toBe('OTP_INVALID');
    expect((await reset(u.phone, wrong, 'newpass987')).body.error.code).toBe('OTP_LOCKED');
    expect((await reset(u.phone, right, 'newpass987')).status).toBe(400);
    expect((await login(u.phone, 'pass1234')).status).toBe(200);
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
