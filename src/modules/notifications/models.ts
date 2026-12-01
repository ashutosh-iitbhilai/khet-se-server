import { Schema, model, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';

/**
 * In-app inbox: one row per message a user sees under the bell icon.
 * Rows older than 180 days are removed automatically.
 */
export interface INotification {
  user: Types.ObjectId;
  /** Template name, e.g. "order_accepted". */
  type: string;
  title: string;
  body: string;
  /** Web app path to open, e.g. /account/orders/<id>. */
  link?: string;
  readAt?: Date | null;
  /** Stops the same event from notifying the same user twice. */
  dedupeKey?: string;
  createdAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, required: true },
    title: { type: String, required: true, maxlength: 200 },
    body: { type: String, required: true, maxlength: 1000 },
    link: { type: String, maxlength: 300 },
    readAt: { type: Date, default: null },
    dedupeKey: { type: String, select: false },
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: jsonTransform },
);
notificationSchema.index({ user: 1, createdAt: -1 });
notificationSchema.index({ user: 1, readAt: 1 });
notificationSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });

export const Notification = model<INotification>('Notification', notificationSchema, 'notifications');

/**
 * Outbox for messages that leave the system (SMS, email). Rows are written together with the
 * change that caused them and sent by the `dispatch-notifications` job, with retries, so a slow or
 * failing provider never slows down or breaks an order or a review decision.
 */
export const OUTBOX_CHANNELS = ['sms', 'email'] as const;
export type OutboxChannel = (typeof OUTBOX_CHANNELS)[number];
export const OUTBOX_STATUSES = ['pending', 'sent', 'failed', 'skipped'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export interface IOutboxMessage {
  channel: OutboxChannel;
  user?: Types.ObjectId;
  /** Phone number (10 digits) or email address. */
  to: string;
  template: string;
  /** Template variables (SMS) and the rendered text (both channels). */
  vars: Record<string, string>;
  subject?: string;
  text: string;
  html?: string;
  status: OutboxStatus;
  attempts: number;
  /** When the dispatcher may (re)try. Also a lease: claiming pushes it forward. */
  nextAttemptAt: Date;
  lastError?: string;
  sentAt?: Date;
  /** Stops the same event from producing the same message twice. */
  dedupeKey?: string;
  createdAt: Date;
}

const outboxSchema = new Schema<IOutboxMessage>(
  {
    channel: { type: String, enum: OUTBOX_CHANNELS, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    to: { type: String, required: true },
    template: { type: String, required: true },
    vars: { type: Schema.Types.Mixed, default: {} },
    subject: String,
    text: { type: String, required: true },
    html: String,
    status: { type: String, enum: OUTBOX_STATUSES, default: 'pending' },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    lastError: { type: String, maxlength: 500 },
    sentAt: Date,
    dedupeKey: String,
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: jsonTransform },
);
outboxSchema.index({ status: 1, nextAttemptAt: 1 });
outboxSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });
// Delivered and abandoned messages are kept 30 days for support questions.
outboxSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export const OutboxMessage = model<IOutboxMessage>('OutboxMessage', outboxSchema, 'notificationOutbox');
