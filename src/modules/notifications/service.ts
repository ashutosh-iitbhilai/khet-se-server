/**
 * Notification service: the only way the rest of Khet Se tells a person something.
 *
 *   notify(user, template, vars)  → in-app inbox row (always) + outbox rows for SMS / email
 *                                   (per template), written in the caller's transaction
 *   dispatchOutbox()              → background job: sends due outbox rows, retries with backoff
 *   sendOtp(email, code)          → login and reset codes by email: sent immediately, never stored
 */
import type { ClientSession, Types } from 'mongoose';
import { User } from '../../models/User';
import { ApiError } from '../../utils/ApiError';
import { logger } from '../../utils/logger';
import { layout, sendEmail } from '../../services/email.service';
import { env } from '../../config/env';
import { Notification, OutboxMessage, type IOutboxMessage } from './models';
import { sendSms, smsTemplateAvailable } from './sms';
import { render, type TemplateName } from './templates';

type Id = string | Types.ObjectId;

export interface NotifyOptions {
  session?: ClientSession;
  /** Same key → the message is created once, even if the event is processed twice. */
  dedupeKey?: string;
}

/** Tells one user something. Never throws for delivery problems; those are the dispatcher's job. */
export async function notify(userId: Id, template: TemplateName, vars: Record<string, string>, opts: NotifyOptions = {}) {
  const { session, dedupeKey } = opts;
  const user = await User.findById(userId, 'phone email status').session(session ?? null).lean();
  if (!user) return;
  const msg = render(template, vars);

  const outbox: Partial<IOutboxMessage>[] = [];
  if (msg.sms && user.phone && smsTemplateAvailable(template)) {
    outbox.push({ channel: 'sms', user: user._id, to: user.phone, template, vars, text: `${msg.title}. ${msg.body}` });
  }
  if (msg.email && user.email) {
    const url = msg.link ? `${env.WEB_URL}${msg.link}` : undefined;
    outbox.push({
      channel: 'email',
      user: user._id,
      to: user.email,
      template,
      vars,
      subject: msg.title,
      text: url ? `${msg.body}\n\n${url}` : msg.body,
      html: layout({ heading: msg.title, paragraphs: [msg.body], button: url ? { label: 'Open Khet Se', url } : undefined }),
    });
  }

  const key = dedupeKey ? `${dedupeKey}:${String(user._id)}` : undefined;
  // Check first rather than rely on the unique index: inside a transaction a duplicate-key
  // error would abort the caller's whole change.
  if (key && (await Notification.exists({ dedupeKey: key }).session(session ?? null))) return;
  try {
    await Notification.create([{ user: user._id, type: template, title: msg.title, body: msg.body, link: msg.link, dedupeKey: key }], { session });
    if (outbox.length) {
      await OutboxMessage.create(
        outbox.map((o) => ({ ...o, dedupeKey: key ? `${key}:${o.channel}` : undefined })),
        { session, ordered: true },
      );
    }
  } catch (err) {
    if (!session && (err as { code?: number }).code === 11000) return; // a concurrent duplicate won
    throw err;
  }
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

export async function inbox(userId: string, page: number, limit: number, unreadOnly = false) {
  const filter = { user: userId, ...(unreadOnly ? { readAt: null } : {}) };
  const [items, total, unread] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    Notification.countDocuments(filter),
    Notification.countDocuments({ user: userId, readAt: null }),
  ]);
  return { items, meta: { page, limit, total, totalPages: Math.ceil(total / limit), unread } };
}

export const unreadCount = (userId: string) => Notification.countDocuments({ user: userId, readAt: null });

export async function markRead(userId: string, id: string) {
  const n = await Notification.findOneAndUpdate({ _id: id, user: userId }, [{ $set: { readAt: { $ifNull: ['$readAt', '$$NOW'] } } }], { new: true });
  if (!n) throw ApiError.notFound('Notification not found');
  return n;
}

export async function markAllRead(userId: string) {
  const r = await Notification.updateMany({ user: userId, readAt: null }, { $set: { readAt: new Date() } });
  return { updated: r.modifiedCount };
}

// ─── Outbox dispatcher ──────────────────────────────────────────────────────

export const MAX_ATTEMPTS = 5;
/** 1 min, 5 min, 15 min, 1 h between tries. */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** A claimed row is not picked up again for this long (covers a crash mid-send). */
const LEASE_MS = 2 * 60_000;

async function deliver(m: IOutboxMessage) {
  if (m.channel === 'sms') return sendSms({ to: m.to, template: m.template, vars: m.vars, text: m.text });
  return sendEmail({ to: m.to, subject: m.subject ?? 'Khet Se', text: m.text, html: m.html ?? m.text, kind: `notification:${m.template}` });
}

/**
 * Sends due messages. Each row is claimed with an atomic update, so several API instances can
 * run this at once without sending anything twice.
 */
export async function dispatchOutbox(batch = 50) {
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < batch; i++) {
    const now = new Date();
    const m = await OutboxMessage.findOneAndUpdate(
      { status: 'pending', nextAttemptAt: { $lte: now } },
      { $inc: { attempts: 1 }, $set: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) } },
      { sort: { nextAttemptAt: 1 }, new: true },
    );
    if (!m) break;
    try {
      await deliver(m);
      await OutboxMessage.updateOne({ _id: m._id }, { $set: { status: 'sent', sentAt: new Date() }, $unset: { lastError: 1 } });
      sent++;
    } catch (err) {
      const error = (err as Error).message.slice(0, 500);
      const giveUp = m.attempts >= MAX_ATTEMPTS;
      await OutboxMessage.updateOne(
        { _id: m._id },
        { $set: { status: giveUp ? 'failed' : 'pending', lastError: error, nextAttemptAt: new Date(Date.now() + BACKOFF_MS[Math.min(m.attempts - 1, BACKOFF_MS.length - 1)]!) } },
      );
      if (giveUp) {
        failed++;
        logger.error(`Gave up sending ${m.channel} "${m.template}" (${String(m._id)}) after ${m.attempts} tries: ${error}`);
      }
    }
  }
  return { sent, failed };
}

/** Admin view: counts by channel and status, and the latest failures. */
export async function outboxHealth() {
  const [counts, failures] = await Promise.all([
    OutboxMessage.aggregate<{ _id: { channel: string; status: string }; n: number }>([
      { $group: { _id: { channel: '$channel', status: '$status' }, n: { $sum: 1 } } },
    ]),
    OutboxMessage.find({ status: 'failed' }, 'channel template to attempts lastError createdAt').sort({ createdAt: -1 }).limit(20).lean(),
  ]);
  return {
    counts: counts.map((c) => ({ channel: c._id.channel, status: c._id.status, count: c.n })),
    failures: failures.map((f) => ({ id: String(f._id), channel: f.channel, template: f.template, to: f.to.replace(/.(?=.{3})/g, '•'), attempts: f.attempts, error: f.lastError, at: f.createdAt })),
  };
}

// ─── Login codes ────────────────────────────────────────────────────────────

/** Whether codes can really reach people's inboxes. */
export const emailDeliverable = () => env.EMAIL_PROVIDER !== 'log';

/** Sends a login or reset code by email right away. The code is never written to the database or the outbox. */
const OTP_TEXT = {
  login: { what: 'Khet Se login code', kind: 'login-code', subject: 'Your Khet Se login code', heading: 'Your login code', use: 'log in' },
  reset: { what: 'code to reset your Khet Se password', kind: 'reset-code', subject: 'Your Khet Se password reset code', heading: 'Reset your password', use: 'choose a new password' },
  signup: { what: 'code to confirm your email for Khet Se', kind: 'signup-code', subject: 'Confirm your email for Khet Se', heading: 'Confirm your email', use: 'finish creating your account' },
} as const;

export async function sendOtp(to: string, code: string, minutes: number, purpose: keyof typeof OTP_TEXT = 'login') {
  const t = OTP_TEXT[purpose];
  const line = `${code} is your ${t.what}. It expires in ${minutes} minutes. Do not share it with anyone.`;
  await sendEmail({
    to,
    kind: t.kind,
    // No digits in the subject: Gmail often filters code-like subjects from shared senders.
    subject: t.subject,
    text: `${line}\n\nIf you didn't ask for this code, ignore this email.`,
    html: layout({
      heading: t.heading,
      paragraphs: [`Use this code to ${t.use}. It expires in ${minutes} minutes.`],
      code,
      footer: "Do not share this code with anyone. If you didn't ask for it, ignore this email.",
    }),
  });
}
