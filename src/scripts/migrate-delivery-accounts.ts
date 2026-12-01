/**
 * Admins now do the deliveries, so the separate "delivery" account type is gone.
 *
 *   - delivery accounts become customer accounts (they can still log in and shop) and are
 *     signed out everywhere, because their sessions carry the old role;
 *   - deliveries they had taken but not picked up go back to the open list for admins;
 *   - deliveries already picked up stay as they are: any admin can finish them.
 *
 * Idempotent. Runs as part of `npm run migrate:workflows`.
 */
import { Delivery } from '../models/Delivery';
import { DeliveryPartner } from '../models/DeliveryPartner';
import { Order } from '../models/Order';
import { Session } from '../models/Session';
import { User } from '../models/User';

export async function migrateDeliveryAccounts(log: (m: string) => void = () => undefined) {
  // Raw collection: "delivery" is no longer a valid role in the schema.
  const riders = await User.collection.find({ role: 'delivery' }, { projection: { _id: 1 } }).toArray();
  if (!riders.length) {
    log('Delivery accounts: none left to convert');
    return { converted: 0, released: 0 };
  }
  const ids = riders.map((r) => r._id);
  const partners = await DeliveryPartner.find({ user: { $in: ids } }, '_id').lean();
  const partnerIds = partners.map((p) => p._id);

  const waiting = await Delivery.find({ partner: { $in: partnerIds }, status: 'assigned' }, 'order group').lean();
  for (const j of waiting) {
    await Delivery.updateOne({ _id: j._id, status: 'assigned' }, { $set: { status: 'requested', partner: null }, $unset: { assignedAt: 1 } });
    await Order.updateOne({ _id: j.order, 'groups._id': j.group }, { $unset: { 'groups.$.courier': 1 } });
  }
  await User.collection.updateMany({ _id: { $in: ids }, role: 'delivery' }, { $set: { role: 'customer', updatedAt: new Date() } });
  await Session.updateMany({ user: { $in: ids }, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'role_changed' } });
  log(`Delivery accounts: ${ids.length} converted to customer accounts; ${waiting.length} untaken deliveries returned to the open list`);
  return { converted: ids.length, released: waiting.length };
}
