/**
 * Login with a one-time code sent by email. The same flow signs up new addresses:
 *
 *   request(email)            → 6-digit code by email (5 min), resend after 30 s, 5 codes / hour
 *   verify(email, code)       → known address: signed in
 *                               new address:   { needsSignup, signupToken } (valid 15 min)
 *   signup(token, name, role, phone?) → account created (no password needed), signed in
 *
 * Forgot password uses the same codes with purpose "reset":
 *
 *   requestOtp(email, ip, 'reset')     → code by email, only if the address has an active account
 *                                        (the answer is the same either way)
 *   resetWithOtp(email, code, password) → new password, every old session ended, signed in
 *
 * Registering with a password confirms the email first, with purpose "signup":
 *
 *   requestOtp(email, ip, 'signup')    → code by email, refused when the address already has an account
 *   auth.service.register(…, code)     → consumeSignupCode, then the account is created
 *
 * Wrong codes: 5 tries per code, then a new code is needed. Answers never reveal whether a
 * address has an account until the code is proven.
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { env, isProd } from '../../config/env';
import { User } from '../../models/User';
import { ApiError } from '../../utils/ApiError';
import { logger } from '../../utils/logger';
import { ensureFarmerForUser } from '../../services/farmer.service';
import { ensurePartner } from '../../models/DeliveryPartner';
import { endAllSessions, startSession, type SessionMeta } from '../../services/session.service';
import { PasswordReset } from '../../models/PasswordReset';
import { emailDeliverable, sendOtp } from '../notifications';
import { OtpChallenge, type OtpPurpose } from './model';

export const OTP = {
  digits: 6,
  maxAttempts: 5,
  /** Unexpired codes that still work (emails can arrive late, after asking again). */
  validCodes: 3,
  resendAfterSeconds: 30,
  maxPerHour: 5,
  signupMinutes: 15,
} as const;

const hmac = (value: string) => crypto.createHmac('sha256', env.JWT_SECRET).update(value).digest('hex');
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Codes work wherever a real email provider is set, and always in development. */
export const otpAvailable = () => emailDeliverable() || !isProd;

/** "ramesh@gmail.com" → "ra•••@gmail.com" */
const masked = (email: string) => {
  const [user, domain] = email.split('@');
  return `${user.slice(0, 2)}•••@${domain}`;
};

/**
 * Development without an email provider: the code is returned to the screen so it can be tested
 * without reading the API log. Never in production or tests.
 */
const showCodeOnScreen = () => env.NODE_ENV === 'development' && env.EMAIL_PROVIDER === 'log';

/** Old rows written before `purpose` existed are login codes. */
const purposeFilter = (purpose: OtpPurpose) => (purpose === 'login' ? { purpose: { $in: ['login', null] } } : { purpose });

export async function requestOtp(rawEmail: string, ip?: string, purpose: OtpPurpose = 'login') {
  const email = rawEmail.trim().toLowerCase();
  if (!otpAvailable()) {
    throw new ApiError(503, 'OTP_UNAVAILABLE', purpose === 'signup' ? 'Email confirmation is not available right now. Please try again later.' : purpose === 'reset' ? 'Reset by code is not available right now. Please try again later.' : 'Login with a code is not available right now. Please use your password.');
  }
  if (purpose === 'signup' && (await User.exists({ email }))) {
    throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists. Log in instead.', [{ field: 'email', message: 'Already registered' }]);
  }
  const now = Date.now();

  const recent = await OtpChallenge.find({ email, createdAt: { $gte: new Date(now - 3600_000) } }, 'createdAt purpose').sort({ createdAt: -1 }).lean();
  // The resend wait is per kind of code: just after confirming the email at sign-up, a login or
  // reset code can still be asked for straight away. The hourly limit counts every kind.
  const last = recent.find((r) => (r.purpose ?? 'login') === purpose);
  if (last && now - last.createdAt.getTime() < OTP.resendAfterSeconds * 1000) {
    const wait = Math.ceil((OTP.resendAfterSeconds * 1000 - (now - last.createdAt.getTime())) / 1000);
    throw new ApiError(429, 'OTP_TOO_SOON', `Please wait ${wait} seconds before asking for a new code.`, { retryAfter: wait });
  }
  if (recent.length >= OTP.maxPerHour) {
    throw new ApiError(429, 'OTP_LIMIT', 'Too many codes for this email. Please try again in an hour, or log in with your password.');
  }

  const code = crypto.randomInt(0, 10 ** OTP.digits).toString().padStart(OTP.digits, '0');
  // Earlier codes stay valid until they expire: emails can arrive late, and someone who asked
  // again must still be able to use the code that reaches them first. Only the newest
  // OTP.validCodes count (see consumeCode).
  const challenge = await OtpChallenge.create({ email, purpose, codeHash: hmac(`${email}:${code}`), expiresAt: new Date(now + env.OTP_TTL_MINUTES * 60_000), ip: ip?.slice(0, 64) });
  // Reset codes go only to addresses with an active account. The row is still written, so limits
  // and the answer are the same either way and nobody can tell which addresses are registered.
  if (purpose === 'reset' && !(await User.exists({ email, status: 'active' }))) {
    return { sentTo: masked(email), expiresInSeconds: env.OTP_TTL_MINUTES * 60, resendInSeconds: OTP.resendAfterSeconds, length: OTP.digits };
  }
  try {
    await sendOtp(email, code, env.OTP_TTL_MINUTES, purpose);
  } catch (err) {
    await OtpChallenge.deleteOne({ _id: challenge._id });
    logger.error('Login code could not be sent', err);
    throw new ApiError(502, 'EMAIL_FAILED', 'We could not send the code. Please try again in a minute.');
  }
  return {
    sentTo: masked(email),
    expiresInSeconds: env.OTP_TTL_MINUTES * 60,
    resendInSeconds: OTP.resendAfterSeconds,
    length: OTP.digits,
    ...(showCodeOnScreen() ? { devCode: code } : {}),
  };
}

/**
 * Checks a code against the newest few unexpired codes of this kind and uses it up (closing the
 * others too). Wrong tries are counted on the newest code, so asking again never adds guesses.
 */
async function consumeCode(rawEmail: string, code: string, purpose: OtpPurpose) {
  const email = rawEmail.trim().toLowerCase();
  const now = new Date();
  const scope = { email, ...purposeFilter(purpose), consumedAt: null };
  const open = await OtpChallenge.find({ ...scope, expiresAt: { $gt: now } }).sort({ createdAt: -1 }).limit(OTP.validCodes);
  if (!open.length) throw new ApiError(400, 'OTP_EXPIRED', 'This code has expired. Ask for a new one.');
  const newest = open[0]!;
  const tries = Math.max(...open.map((o) => o.attempts));
  if (tries >= OTP.maxAttempts) throw new ApiError(429, 'OTP_LOCKED', 'Too many wrong codes. Ask for a new one.');

  // Count the try first (atomic), so parallel guesses cannot exceed the limit.
  const counted = await OtpChallenge.findOneAndUpdate({ _id: newest._id, consumedAt: null, attempts: { $lt: OTP.maxAttempts } }, { $inc: { attempts: 1 } }, { new: true });
  if (!counted) throw new ApiError(429, 'OTP_LOCKED', 'Too many wrong codes. Ask for a new one.');

  const given = Buffer.from(hmac(`${email}:${code}`), 'hex');
  const match = open.find((o) => crypto.timingSafeEqual(Buffer.from(o.codeHash, 'hex'), given));
  if (!match) {
    const left = OTP.maxAttempts - Math.max(counted.attempts, tries + 1);
    if (left <= 0) {
      await OtpChallenge.updateMany({ _id: { $in: open.map((o) => o._id) } }, { $set: { consumedAt: new Date() } });
      throw new ApiError(429, 'OTP_LOCKED', 'Too many wrong codes. Ask for a new one.');
    }
    throw new ApiError(400, 'OTP_INVALID', `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.`, [{ field: 'code', message: 'Wrong code' }]);
  }
  const used = await OtpChallenge.findOneAndUpdate({ _id: match._id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { new: true });
  if (!used) throw new ApiError(400, 'OTP_EXPIRED', 'This code was already used. Ask for a new one.');
  // One code signs you in once: the other open codes stop working.
  await OtpChallenge.updateMany({ ...scope, _id: { $ne: used._id } }, { $set: { consumedAt: new Date() } });
  return used;
}

/** Registration with a password: proves the address before the account is created. */
export async function consumeSignupCode(email: string, code: string) {
  await consumeCode(email, code, 'signup');
}

export async function verifyOtp(email: string, code: string, meta: SessionMeta = {}) {
  const used = await consumeCode(email, code, 'login');
  const user = await User.findOne({ email: used.email });
  if (user) {
    if (user.status !== 'active') throw ApiError.forbidden('This account has been suspended. Please contact support.');
    user.lastLoginAt = new Date();
    await user.save();
    await OtpChallenge.updateOne({ _id: used._id }, { $set: { user: user._id } });
    return { tokens: await startSession(user, meta) };
  }

  const signupToken = crypto.randomBytes(32).toString('base64url');
  await OtpChallenge.updateOne(
    { _id: used._id },
    { $set: { signupTokenHash: sha256(signupToken), signupExpiresAt: new Date(Date.now() + OTP.signupMinutes * 60_000) } },
  );
  return { signup: { signupToken, email: used.email } };
}

/**
 * Forgot password: sets a new password after the reset code is proven. Every old session is
 * ended (anyone signed in with the old password is logged out), open email reset links stop
 * working, and the person is signed in.
 */
export async function resetWithOtp(email: string, code: string, password: string, meta: SessionMeta = {}) {
  const used = await consumeCode(email, code, 'reset');
  const user = await User.findOne({ email: used.email });
  // A reset code is only sent to active accounts; this covers a suspension in the meantime.
  if (!user || user.status !== 'active') throw new ApiError(400, 'OTP_INVALID', 'Wrong code. Ask for a new one.');
  user.passwordHash = await bcrypt.hash(password, 12);
  user.lastLoginAt = new Date();
  await user.save();
  await OtpChallenge.updateOne({ _id: used._id }, { $set: { user: user._id } });
  await PasswordReset.deleteMany({ user: user._id, usedAt: null });
  const ended = await endAllSessions(user._id, 'password_reset');
  logger.info(`Password reset by email code for user ${user._id} (${ended} sessions ended)`);
  return startSession(user, meta);
}

export type OtpRole = 'customer' | 'farmer' | 'delivery';

/** Finishes sign-up for an email address that was just verified. The mobile number is optional. */
export async function signupWithOtp(input: { signupToken: string; name: string; role: OtpRole; phone?: string }, meta: SessionMeta = {}) {
  const ch = await OtpChallenge.findOneAndUpdate(
    { signupTokenHash: sha256(input.signupToken), signupExpiresAt: { $gt: new Date() }, signupUsedAt: null },
    { $set: { signupUsedAt: new Date() } },
    { new: true },
  );
  if (!ch) throw new ApiError(400, 'SIGNUP_EXPIRED', 'This sign-up has expired. Please verify your email again.');
  if (await User.exists({ email: ch.email })) {
    throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists. Log in instead.');
  }
  if (input.phone && (await User.exists({ phone: input.phone }))) {
    await OtpChallenge.updateOne({ _id: ch._id }, { $set: { signupUsedAt: null } }); // let them fix the number
    throw new ApiError(409, 'PHONE_TAKEN', 'An account with this mobile number already exists.', [{ field: 'phone', message: 'Already registered' }]);
  }
  const user = await User.create({ name: input.name, email: ch.email, phone: input.phone, role: input.role, emailVerifiedAt: new Date(), lastLoginAt: new Date() });
  if (user.role === 'farmer') await ensureFarmerForUser(user._id);
  if (user.role === 'delivery') await ensurePartner(user._id);
  await OtpChallenge.updateOne({ _id: ch._id }, { $set: { user: user._id } });
  return startSession(user, meta);
}
