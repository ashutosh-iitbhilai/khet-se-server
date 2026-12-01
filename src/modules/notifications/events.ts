/**
 * Turns things that happen elsewhere into messages. Domain code never builds message text:
 *
 *   - workflow changes (verification, certificates, listings, batches) arrive through the
 *     workflow engine's onTransition hook, inside the same transaction;
 *   - order changes are reported by the order service after they commit.
 */
import type { ClientSession, Types } from 'mongoose';
import { onTransition, type TransitionEvent } from '../../core/workflow';
import { Farmer } from '../../models/Farmer';
import { Product } from '../../models/Product';
import { User } from '../../models/User';
import type { OrderDocument } from '../../models/Order';
import { logger } from '../../utils/logger';
import { notify } from './service';
import type { TemplateName } from './templates';

type Id = string | Types.ObjectId;

const tz = 'Asia/Kolkata';
const day = (d?: Date | null) => (d ? new Date(d).toLocaleDateString('en-IN', { timeZone: tz, day: 'numeric', month: 'short' }) : 'soon');
const time = (d?: Date | null) =>
  d ? new Date(d).toLocaleString('en-IN', { timeZone: tz, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : 'soon';
const rupees = (n: number) => (Math.round(n * 100) / 100).toString();

async function farmerUser(farmerId: Id, session?: ClientSession) {
  const f = await Farmer.findById(farmerId, 'user').session(session ?? null).lean();
  return f?.user;
}

// ─── Workflow changes ───────────────────────────────────────────────────────

/** Which state changes a farmer hears about. Their own actions never notify them. */
async function onWorkflowChange(e: TransitionEvent, session?: ClientSession) {
  if (e.actor.role === 'farmer') return;
  const doc = e.doc as Record<string, unknown> & { workflow?: { version?: number } };
  const reason = e.reason ?? '';
  let template: TemplateName | undefined;
  let vars: Record<string, string> = { reason };
  let owner: Id | undefined;

  switch (e.entityType) {
    case 'onboardingApplication': {
      template = ({ ACTIVE: 'application_approved', ACTION_REQUIRED: 'application_info_requested', REJECTED: 'application_rejected', SUSPENDED: 'application_suspended' } as const)[
        e.to as 'ACTIVE'
      ];
      owner = doc.user as Id;
      break;
    }
    case 'farm': {
      if (e.to === 'VERIFIED' && e.actor.role === 'admin') template = 'farm_approved';
      else if (['ACTION_REQUIRED', 'REJECTED', 'SUSPENDED'].includes(e.to)) template = 'farm_needs_attention';
      vars = { ...vars, name: String(doc.name ?? 'Your farm') };
      break;
    }
    case 'certificate':
      template = ({ VERIFIED: 'certificate_verified', REJECTED: 'certificate_rejected', EXPIRED: 'certificate_expired' } as const)[e.to as 'VERIFIED'];
      break;
    case 'listing': {
      template = ({ PUBLISHED: 'listing_live', ACTION_REQUIRED: 'listing_needs_attention', REJECTED: 'listing_needs_attention', EXPIRED: 'listing_expired' } as const)[
        e.to as 'PUBLISHED'
      ];
      if (template) {
        const p = await Product.findById(doc.product, 'name').session(session ?? null).lean();
        vars = { ...vars, product: p?.name ?? 'Your listing', id: String(doc._id) };
      }
      break;
    }
    case 'batch':
      if (e.to === 'REJECTED') template = 'batch_rejected';
      vars = { ...vars, code: String(doc.code ?? ''), listing: String(doc.listing ?? '') };
      break;
  }
  if (!template) return;
  owner ??= doc.farmer ? await farmerUser(doc.farmer as Id, session) : undefined;
  if (!owner) return;
  await notify(owner, template, vars, { session, dedupeKey: `wf:${e.entityType}:${String(e.entityId)}:${doc.workflow?.version ?? e.to}` });
}

let registered = false;
/** Called once at start-up (index.ts). */
export function registerNotificationHooks() {
  if (registered) return;
  registered = true;
  onTransition(onWorkflowChange);
}

// ─── Orders ─────────────────────────────────────────────────────────────────

/** Best effort: an order is never failed or slowed by its notifications. */
function safely(what: string, fn: () => Promise<unknown>) {
  void fn().catch((err) => logger.error(`Notification for ${what} failed`, err));
}

/** A new order: the customer gets a receipt, each farmer a new-order alert. */
export function orderPlaced(order: OrderDocument) {
  safely(`order ${order.orderNumber}`, async () => {
    const base = { orderNumber: order.orderNumber, orderId: String(order._id) };
    await notify(order.customer, 'order_placed', { ...base, total: rupees(order.grandTotal) }, { dedupeKey: `order:${String(order._id)}:placed` });
    // Unpaid online orders are hidden from farmers until paid; Khet Se takes cash on delivery.
    if (order.paymentMethod !== 'cod') return;
    for (const g of order.groups) {
      const user = await farmerUser(g.farmer);
      if (!user) continue;
      await notify(
        user,
        'order_new_farmer',
        { ...base, items: String(g.items.length), amount: rupees(g.total), acceptBy: time(g.acceptBy) },
        { dedupeKey: `order:${String(order._id)}:${String(g._id)}:new` },
      );
    }
  });
}

const CUSTOMER_TEMPLATE: Partial<Record<string, TemplateName>> = {
  accepted: 'order_accepted',
  rejected: 'order_rejected',
  packed: 'order_packed',
  out_for_delivery: 'order_out_for_delivery',
  delivered: 'order_delivered',
  cancelled: 'order_cancelled',
};

/** One farm's part of an order changed status. */
export function orderGroupChanged(order: OrderDocument, groupId: string, to: string, actor: string, note?: string) {
  const g = order.groups.id(groupId);
  if (!g) return;
  safely(`order ${order.orderNumber} → ${to}`, async () => {
    const vars = {
      orderNumber: order.orderNumber,
      orderId: String(order._id),
      farmName: g.farmName,
      date: day(g.scheduledFor),
      reason: note ?? g.cancelReason ?? '',
      amount: rupees(order.paymentMethod === 'cod' && !g.paymentCollected ? g.total : 0),
      code: g.handoverCode,
      by: actor,
    };
    const key = `order:${String(order._id)}:${groupId}:${to}`;
    // The customer hears about everything they did not do themselves.
    const template = CUSTOMER_TEMPLATE[to];
    if (template && actor !== 'customer') await notify(order.customer, template, vars, { dedupeKey: key });
    // The farmer hears about cancellations they did not make.
    if (to === 'cancelled' && actor !== 'farmer') {
      const user = await farmerUser(g.farmer);
      if (user) await notify(user, 'order_cancelled_farmer', vars, { dedupeKey: `${key}:farmer` });
    }
  });
}

/** A farmer handed a delivery to Khet Se: every active admin sees it. */
export function deliveryRequested(order: OrderDocument, groupId: string) {
  const g = order.groups.id(groupId);
  if (!g) return;
  safely(`delivery request ${order.orderNumber}`, async () => {
    const admins = await User.find({ role: 'admin', status: 'active' }, '_id').lean();
    const vars = {
      farmName: g.farmName,
      orderNumber: order.orderNumber,
      distance: String(Math.round(g.distanceKm * 10) / 10),
      cash: rupees(order.paymentMethod === 'cod' && !g.paymentCollected ? g.total : 0),
      date: day(g.scheduledFor),
    };
    // A farmer may withdraw and ask again; each request is news, so no dedupe key here.
    for (const a of admins) await notify(a._id, 'delivery_requested', vars);
  });
}
