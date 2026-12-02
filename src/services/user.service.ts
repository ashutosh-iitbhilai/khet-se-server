import { User } from '../models/User';
import { ApiError } from '../utils/ApiError';
import { endAllSessions, startSession, type SessionMeta } from './session.service';
import { ensureFarmerForUser } from './farmer.service';
import { Order } from '../models/Order';
import type { UpdateMeInput } from '../validators/user.validator';

export async function updateMe(userId: string, input: UpdateMeInput) {
  const user = await User.findById(userId);
  if (!user) throw ApiError.notFound('User not found');

  if (input.phone && input.phone !== user.phone && (await User.exists({ phone: input.phone, _id: { $ne: user._id } }))) {
    throw ApiError.conflict('This mobile number is already used by another account', [
      { field: 'phone', message: 'Already in use' },
    ]);
  }

  if (input.email && input.email !== user.email && (await User.exists({ email: input.email, _id: { $ne: user._id } }))) {
    throw ApiError.conflict('This email is already used by another account', [{ field: 'email', message: 'Already in use' }]);
  }

  if (input.name !== undefined) user.name = input.name;
  if (input.email) user.email = input.email;
  if (input.phone !== undefined) user.phone = input.phone || undefined;
  await user.save();
  return user;
}

/**
 * Suspends or re-activates an account. Suspension ends every session immediately, so the
 * user is locked out within ACCESS_TOKEN_TTL (their current access token's remaining life).
 */
export async function setUserStatus(userId: string, status: 'active' | 'suspended') {
  const user = await User.findByIdAndUpdate(userId, { $set: { status } }, { new: true });
  if (!user) throw ApiError.notFound('User not found');
  if (status === 'suspended') await endAllSessions(user._id, 'suspended');
  return user;
}

/**
 * A customer starts selling: the same account (same email and mobile) becomes a farmer account
 * and goes through farmer verification. Farmers can't shop, so open orders must finish first.
 * Every session is ended (the role is part of the login), and a new one is started here.
 */
export async function startSelling(userId: string, meta: SessionMeta = {}) {
  const user = await User.findById(userId);
  if (!user) throw ApiError.notFound('User not found');
  if (user.role === 'farmer') throw ApiError.conflict('This account is already a farmer account');
  if (user.role !== 'customer') throw ApiError.forbidden();
  if (!user.phone) throw ApiError.badRequest('Add your mobile number first: customers and our team reach farmers on it', [{ field: 'phone', message: 'Required to sell' }]);
  const open = await Order.countDocuments({ customer: user._id, status: { $in: ['placed', 'in_progress'] } });
  if (open) throw new ApiError(409, 'OPEN_ORDERS', `You have ${open} order${open === 1 ? '' : 's'} still in progress. Start selling once ${open === 1 ? 'it is' : 'they are'} delivered or cancelled.`);
  const updated = await User.findOneAndUpdate({ _id: user._id, role: 'customer' }, { $set: { role: 'farmer' } }, { new: true });
  if (!updated) throw ApiError.conflict('This account changed in the meantime. Reload and try again.');
  await ensureFarmerForUser(updated._id);
  await endAllSessions(updated._id, 'role_changed');
  return startSession(updated, meta);
}
