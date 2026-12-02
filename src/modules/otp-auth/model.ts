import { Schema, model, type Types } from 'mongoose';

/**
 * One code sent to one email address, to log in, to reset the password or to confirm the address
 * when registering with a password. The code itself is never stored: only an HMAC of it.
 * A new request replaces any open code for the address. Rows disappear after a day (they are
 * kept that long only to count sends per hour).
 */
export type OtpPurpose = 'login' | 'reset' | 'signup';

export interface IOtpChallenge {
  email: string;
  /** A login code never resets a password, and a reset code never logs in. */
  purpose: OtpPurpose;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  /** Set when the right code was entered, or when a newer code replaced this one. */
  consumedAt?: Date | null;
  /** New addresses: proof the email was verified, to finish sign-up with a name and role. */
  signupTokenHash?: string;
  signupExpiresAt?: Date;
  signupUsedAt?: Date | null;
  user?: Types.ObjectId;
  ip?: string;
  createdAt: Date;
}

const otpSchema = new Schema<IOtpChallenge>(
  {
    email: { type: String, required: true, lowercase: true, trim: true },
    purpose: { type: String, enum: ['login', 'reset', 'signup'], default: 'login' },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    consumedAt: { type: Date, default: null },
    signupTokenHash: String,
    signupExpiresAt: Date,
    signupUsedAt: { type: Date, default: null },
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    ip: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
otpSchema.index({ email: 1, createdAt: -1 });
otpSchema.index({ signupTokenHash: 1 }, { partialFilterExpression: { signupTokenHash: { $type: 'string' } } });
otpSchema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 });

export const OtpChallenge = model<IOtpChallenge>('OtpChallenge', otpSchema, 'otpChallenges');
