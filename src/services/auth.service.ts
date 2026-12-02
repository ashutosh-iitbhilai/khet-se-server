import bcrypt from 'bcryptjs';
import { User, type UserDocument } from '../models/User';
import { ApiError } from '../utils/ApiError';
import { ensureFarmerForUser } from './farmer.service';
import { ensurePartner } from '../models/DeliveryPartner';
import { startSession, type IssuedTokens, type SessionMeta } from './session.service';
import { consumeSignupCode, otpAvailable } from '../modules/otp-auth/service';
import type { LoginInput, RegisterInput } from '../validators/auth.validator';

const BCRYPT_ROUNDS = 12;

export type AuthResult = IssuedTokens;

/**
 * `skipEmailCode` is for server-side scripts only (demo data, whose addresses can't receive
 * email); the HTTP route never passes it.
 */
export async function register(input: RegisterInput, meta: SessionMeta = {}, opts: { skipEmailCode?: boolean } = {}): Promise<AuthResult> {
  if (await User.exists({ phone: input.phone })) {
    throw new ApiError(409, 'PHONE_TAKEN', 'An account with this mobile number already exists. Log in instead.', [
      { field: 'phone', message: 'Already registered' },
    ]);
  }
  const existing = input.email ? await User.findOne({ email: input.email }, 'role').lean() : null;
  if (existing) {
    // A shopper who now wants to sell keeps one account: they switch it from their profile.
    const msg = existing.role === 'customer' && input.role === 'farmer'
      ? 'This email already has a customer account. Log in and choose “Start selling” in your profile to sell with the same account.'
      : 'An account with this email already exists. Log in instead.';
    throw new ApiError(409, 'EMAIL_TAKEN', msg, [{ field: 'email', message: 'Already registered' }]);
  }

  // The email must be proven before the account exists (the code is checked last, so a taken
  // email or number never uses it up).
  const checkCode = otpAvailable() && !opts.skipEmailCode;
  if (checkCode) {
    if (!input.code) {
      throw new ApiError(400, 'CODE_REQUIRED', 'Confirm your email with the code we send to it.', [{ field: 'code', message: 'Enter the 6-digit code from the email' }]);
    }
    await consumeSignupCode(input.email, input.code);
  }

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  const user = await User.create({
    name: input.name,
    email: input.email,
    phone: input.phone,
    passwordHash,
    role: input.role,
    emailVerifiedAt: checkCode ? new Date() : undefined,
  });

  // Farmers get an (empty) profile immediately so the dashboard can guide onboarding.
  if (user.role === 'farmer') await ensureFarmerForUser(user._id);
  // Delivery partners get a profile waiting for an admin's approval.
  if (user.role === 'delivery') await ensurePartner(user._id);

  return startSession(user, meta);
}

export async function login(input: LoginInput, meta: SessionMeta = {}): Promise<AuthResult> {
  const user = await User.findOne('phone' in input ? { phone: input.phone } : { email: input.email }).select('+passwordHash');

  // Same message for an unknown account and a wrong password — don't leak which accounts exist.
  if (!user || !(await user.comparePassword(input.password))) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Incorrect mobile number, email or password');
  }
  if (user.status !== 'active') {
    throw ApiError.forbidden('This account has been suspended. Please contact support.');
  }

  user.lastLoginAt = new Date();
  await user.save();
  return startSession(user, meta);
}

export async function getById(id: string): Promise<UserDocument> {
  const user = await User.findById(id);
  if (!user) throw ApiError.notFound('User not found');
  return user;
}
