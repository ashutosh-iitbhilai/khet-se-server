/**
 * Login with a one-time code sent by SMS. The same flow signs up new numbers:
 *
 *   request(phone)            → 6-digit code by SMS (5 min), resend after 30 s, 5 codes / hour
 *   verify(phone, code)       → known number: signed in
 *                               new number:   { needsSignup, signupToken } (valid 15 min)
 *   signup(token, name, role) → account created (no password needed), signed in
 *
 * Forgot password uses the same codes with purpose "reset":
 *
 *   requestOtp(phone, ip, 'reset')     → code by SMS, only if the number has an active account
 *                                        (the answer is the same either way)
 *   resetWithOtp(phone, code, password) → new password, every old session ended, signed in
 *
 * Wrong codes: 5 tries per code, then a new code is needed. Answers never reveal whether a
 * number has an account until the code is proven.
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { env, isProd } from '../../config/env';
import { User } from '../../models/User';
import { ApiError } from '../../utils/ApiError';
import { logger } from '../../utils/logger';
import { ensureFarmerForUser } from '../../services/farmer.service';
import { endAllSessions, startSession, type SessionMeta } from '../../services/session.service';
import { PasswordReset } from '../../models/PasswordReset';
import { sendOtp, smsDeliverable } from '../notifications';
import { OtpChallenge, type OtpPurpose } from './model';

export const OTP = {
  digits: 6,
  maxAttempts: 5,
  resendAfterSeconds: 30,
  maxPerHour: 5,
  signupMinutes: 15,
} as const;

const hmac = (value: string) => crypto.createHmac('sha256', env.JWT_SECRET).update(value).digest('hex');
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** OTP login works wherever a real SMS provider is set, and always in development. */
export const otpAvailable = () => smsDeliverable() || !isProd;

/**
 * Development without an SMS provider: the code is returned to the screen so it can be tested
 * without reading the API log. Never in production or tests.
 */
const showCodeOnScreen = () => env.NODE_ENV === 'development' && env.SMS_PROVIDER === 'log';

/** Old rows written before `purpose` existed are login codes. */
const purposeFilter = (purpose: OtpPurpose) => (purpose === 'login' ? { purpose: { $in: ['login', null] } } : { purpose });

export async function requestOtp(phone: string, ip?: string, purpose: OtpPurpose = 'login') {
  if (!otpAvailable()) {
    throw new ApiError(503, 'OTP_UNAVAILABLE', purpose === 'reset' ? 'Reset by SMS is not available right now. Use your email instead.' : 'Login with a code is not available right now. Please use your password.');
  }
  const now = Date.now();

  const recent = await OtpChallenge.find({ phone, createdAt: { $gte: new Date(now - 3600_000) } }, 'createdAt').sort({ createdAt: -1 }).lean();
  const last = recent[0];
  if (last && now - last.createdAt.getTime() < OTP.resendAfterSeconds * 1000) {
    const wait = Math.ceil((OTP.resendAfterSeconds * 1000 - (now - last.createdAt.getTime())) / 1000);
    throw new ApiError(429, 'OTP_TOO_SOON', `Please wait ${wait} seconds before asking for a new code.`, { retryAfter: wait });
  }
  if (recent.length >= OTP.maxPerHour) {
    throw new ApiError(429, 'OTP_LIMIT', 'Too many codes for this number. Please try again in an hour, or log in with your password.');
  }

  const code = crypto.randomInt(0, 10 ** OTP.digits).toString().padStart(OTP.digits, '0');
  // Only the newest code works.
  await OtpChallenge.updateMany({ phone, consumedAt: null }, { $set: { consumedAt: new Date() } });
  const challenge = await OtpChallenge.create({ phone, purpose, codeHash: hmac(`${phone}:${code}`), expiresAt: new Date(now + env.OTP_TTL_MINUTES * 60_000), ip: ip?.slice(0, 64) });
  // Reset codes go only to numbers with an active account. The row is still written, so limits
  // and the answer are the same either way and nobody can tell which numbers are registered.
  if (purpose === 'reset' && !(await User.exists({ phone, status: 'active' }))) {
    return { sentTo: `•••••${phone.slice(-5)}`, expiresInSeconds: env.OTP_TTL_MINUTES * 60, resendInSeconds: OTP.resendAfterSeconds, length: OTP.digits };
  }
  try {
    await sendOtp(phone, code, env.OTP_TTL_MINUTES, purpose);
  } catch (err) {
    await OtpChallenge.deleteOne({ _id: challenge._id });
    logger.error('Login code could not be sent', err);
    throw new ApiError(502, 'SMS_FAILED', 'We could not send the code. Please try again in a minute.');
  }
  return {
    sentTo: `•••••${phone.slice(-5)}`,
    expiresInSeconds: env.OTP_TTL_MINUTES * 60,
    resendInSeconds: OTP.resendAfterSeconds,
    length: OTP.digits,
    ...(showCodeOnScreen() ? { devCode: code } : {}),
  };
}

/** Checks a code and uses it up. Wrong codes count towards the limit. */
async function consumeCode(phone: string, code: string, purpose: OtpPurpose) {
  const now = new Date();
  const open = await OtpChallenge.findOne({ phone, ...purposeFilter(purpose), consumedAt: null, expiresAt: { $gt: now } }).sort({ createdAt: -1 });
  if (!open) throw new ApiError(400, 'OTP_EXPIRED', 'This code has expired. Ask for a new one.');

  // Count the try first (atomic), so parallel guesses cannot exceed the limit.
  const counted = await OtpChallenge.findOneAndUpdate({ _id: open._id, consumedAt: null, attempts: { $lt: OTP.maxAttempts } }, { $inc: { attempts: 1 } }, { new: true });
  if (!counted) throw new ApiError(429, 'OTP_LOCKED', 'Too many wrong codes. Ask for a new one.');

  const expected = Buffer.from(counted.codeHash, 'hex');
  const given = Buffer.from(hmac(`${phone}:${code}`), 'hex');
  if (!crypto.timingSafeEqual(expected, given)) {
    const left = OTP.maxAttempts - counted.attempts;
    if (left <= 0) {
      await OtpChallenge.updateOne({ _id: counted._id }, { $set: { consumedAt: new Date() } });
      throw new ApiError(429, 'OTP_LOCKED', 'Too many wrong codes. Ask for a new one.');
    }
    throw new ApiError(400, 'OTP_INVALID', `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.`, [{ field: 'code', message: 'Wrong code' }]);
  }
  const used = await OtpChallenge.findOneAndUpdate({ _id: counted._id, consumedAt: null }, { $set: { consumedAt: new Date() } }, { new: true });
  if (!used) throw new ApiError(400, 'OTP_EXPIRED', 'This code was already used. Ask for a new one.');
  return used;
}

export async function verifyOtp(phone: string, code: string, meta: SessionMeta = {}) {
  const used = await consumeCode(phone, code, 'login');
  const user = await User.findOne({ phone });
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
  return { signup: { signupToken, phone } };
}

/**
 * Forgot password: sets a new password after the reset code is proven. Every old session is
 * ended (anyone signed in with the old password is logged out), open email reset links stop
 * working, and the person is signed in.
 */
export async function resetWithOtp(phone: string, code: string, password: string, meta: SessionMeta = {}) {
  const used = await consumeCode(phone, code, 'reset');
  const user = await User.findOne({ phone });
  // A reset code is only sent to active accounts; this covers a suspension in the meantime.
  if (!user || user.status !== 'active') throw new ApiError(400, 'OTP_INVALID', 'Wrong code. Ask for a new one.');
  user.passwordHash = await bcrypt.hash(password, 12);
  user.lastLoginAt = new Date();
  await user.save();
  await OtpChallenge.updateOne({ _id: used._id }, { $set: { user: user._id } });
  await PasswordReset.deleteMany({ user: user._id, usedAt: null });
  const ended = await endAllSessions(user._id, 'password_reset');
  logger.info(`Password reset by SMS code for user ${user._id} (${ended} sessions ended)`);
  return startSession(user, meta);
}

export type OtpRole = 'customer' | 'farmer';

/** Finishes sign-up for a number that was just verified. */
export async function signupWithOtp(input: { signupToken: string; name: string; role: OtpRole; email?: string }, meta: SessionMeta = {}) {
  const ch = await OtpChallenge.findOneAndUpdate(
    { signupTokenHash: sha256(input.signupToken), signupExpiresAt: { $gt: new Date() }, signupUsedAt: null },
    { $set: { signupUsedAt: new Date() } },
    { new: true },
  );
  if (!ch) throw new ApiError(400, 'SIGNUP_EXPIRED', 'This sign-up has expired. Please verify your number again.');
  if (await User.exists({ phone: ch.phone })) {
    throw new ApiError(409, 'PHONE_TAKEN', 'An account with this mobile number already exists. Log in instead.');
  }
  if (input.email && (await User.exists({ email: input.email }))) {
    await OtpChallenge.updateOne({ _id: ch._id }, { $set: { signupUsedAt: null } }); // let them fix the email
    throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.', [{ field: 'email', message: 'Already registered' }]);
  }
  const user = await User.create({ name: input.name, phone: ch.phone, email: input.email, role: input.role, lastLoginAt: new Date() });
  if (user.role === 'farmer') await ensureFarmerForUser(user._id);
  await OtpChallenge.updateOne({ _id: ch._id }, { $set: { user: user._id } });
  return startSession(user, meta);
}
