import { Schema, model } from 'mongoose';

/**
 * One row per email the app tried to send: what kind, to whom, the provider's message id and
 * whether the provider accepted it. Codes are masked in the subject and the body is not kept.
 * Rows disappear after 30 days. Used to debug "the email never arrived".
 */
export interface IEmailLog {
  kind: string;
  to: string;
  subject: string;
  provider: string;
  /** The provider's id for the message (look it up in the provider's dashboard). */
  providerId?: string;
  status: 'sent' | 'failed' | 'logged';
  error?: string;
  createdAt: Date;
}

const emailLogSchema = new Schema<IEmailLog>(
  {
    kind: { type: String, required: true },
    to: { type: String, required: true },
    subject: { type: String, required: true },
    provider: { type: String, required: true },
    providerId: String,
    status: { type: String, enum: ['sent', 'failed', 'logged'], required: true },
    error: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
emailLogSchema.index({ createdAt: -1 });
emailLogSchema.index({ to: 1, createdAt: -1 });
emailLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86_400 });

export const EmailLog = model<IEmailLog>('EmailLog', emailLogSchema, 'emailLog');
