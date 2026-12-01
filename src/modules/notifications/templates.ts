/**
 * Every message Khet Se sends, in one place. A template turns variables into the in-app text
 * and says which outside channels it also uses. SMS costs money and needs a DLT template, so
 * only time-sensitive messages use it; email goes out only when the user has an address.
 */
export interface Rendered {
  title: string;
  body: string;
  link?: string;
  /** Also send a text message (if the template is configured with the SMS provider). */
  sms?: boolean;
  /** Also send an email (when the user has one). */
  email?: boolean;
}

type Vars = Record<string, string>;
type Template = (v: Vars) => Rendered;

export const TEMPLATES = {
  // ── Orders: customer ──────────────────────────────────────────────────────
  order_placed: (v) => ({
    title: `Order ${v.orderNumber} placed`,
    body: `Pay ₹${v.total} in cash at delivery. Each farmer will confirm their part of the order.`,
    link: `/account/orders/${v.orderId}`,
  }),
  order_accepted: (v) => ({
    title: `${v.farmName} accepted your order`,
    body: `Order ${v.orderNumber}: delivery expected on ${v.date}.`,
    link: `/account/orders/${v.orderId}`,
  }),
  order_rejected: (v) => ({
    title: `${v.farmName} could not take your order`,
    body: `Order ${v.orderNumber}: ${v.reason || 'the farmer declined this part'}. You will not be charged for it.`,
    link: `/account/orders/${v.orderId}`,
  }),
  order_packed: (v) => ({
    title: `${v.farmName} packed your order`,
    body: `Order ${v.orderNumber} is packed and will leave the farm soon.`,
    link: `/account/orders/${v.orderId}`,
  }),
  order_out_for_delivery: (v) => ({
    title: `Your order from ${v.farmName} is on the way`,
    body: `Keep ₹${v.amount} cash ready. Share code ${v.code} only when you receive the order.`,
    link: `/account/orders/${v.orderId}`,
    sms: true,
  }),
  order_delivered: (v) => ({
    title: `Order from ${v.farmName} delivered`,
    body: `Order ${v.orderNumber} was delivered. Thank you for buying directly from the farm.`,
    link: `/account/orders/${v.orderId}`,
  }),
  order_cancelled: (v) => ({
    title: `Order ${v.orderNumber} cancelled`,
    body: `The part from ${v.farmName} was cancelled${v.reason ? `: ${v.reason}` : ''}.`,
    link: `/account/orders/${v.orderId}`,
  }),

  // ── Orders: farmer ────────────────────────────────────────────────────────
  order_new_farmer: (v) => ({
    title: `New order ${v.orderNumber}`,
    body: `${v.items} item(s) for ₹${v.amount}, cash on delivery. Accept or decline by ${v.acceptBy}.`,
    link: '/farmer/orders',
    sms: true,
  }),
  order_cancelled_farmer: (v) => ({
    title: `Order ${v.orderNumber} cancelled`,
    body: `${v.by === 'customer' ? 'The customer cancelled' : 'This order was cancelled'}${v.reason ? `: ${v.reason}` : ''}. The stock is back in your listings.`,
    link: '/farmer/orders',
  }),

  // ── Admin (Khet Se delivers) ──────────────────────────────────────────────
  delivery_requested: (v) => ({
    title: `Delivery needed: ${v.farmName}`,
    body: `Order ${v.orderNumber}, ${v.distance} km to the customer${v.cash !== '0' ? `, collect ₹${v.cash} cash` : ''}. Due ${v.date}.`,
    link: '/admin/deliveries',
  }),

  // ── Farmer onboarding and verification ────────────────────────────────────
  application_approved: () => ({
    title: 'You are verified',
    body: 'Your farmer application was approved. Customers nearby can now see your listings.',
    link: '/farmer',
    sms: true,
    email: true,
  }),
  application_info_requested: (v) => ({
    title: 'More information needed',
    body: `Please update your application: ${v.reason}`,
    link: '/farmer/onboarding',
    email: true,
  }),
  application_rejected: (v) => ({
    title: 'Application not approved',
    body: `Reason: ${v.reason}`,
    link: '/farmer/onboarding',
    email: true,
  }),
  application_suspended: (v) => ({
    title: 'Account suspended',
    body: `Your listings are hidden. Reason: ${v.reason}`,
    link: '/farmer',
    email: true,
  }),
  farm_approved: (v) => ({ title: `${v.name} verified`, body: 'This farm can now sell.', link: '/farmer/farm' }),
  farm_needs_attention: (v) => ({
    title: `${v.name} needs attention`,
    body: v.reason ? `Reason: ${v.reason}` : 'Open the farm to see what needs fixing.',
    link: '/farmer/farm',
    email: true,
  }),
  certificate_verified: () => ({ title: 'Organic certificate verified', body: 'You can now mark your produce as organic.', link: '/farmer/settings' }),
  certificate_rejected: (v) => ({ title: 'Organic certificate not accepted', body: `Reason: ${v.reason}`, link: '/farmer/settings', email: true }),
  certificate_expired: () => ({
    title: 'Organic certificate expired',
    body: 'Your produce is no longer shown as organic. Upload the renewed certificate to restore it.',
    link: '/farmer/settings',
    email: true,
  }),

  // ── Listings and harvest batches ──────────────────────────────────────────
  listing_live: (v) => ({ title: `${v.product} is on sale`, body: 'Customers nearby can buy it now.', link: `/farmer/products/${v.id}` }),
  listing_needs_attention: (v) => ({
    title: `${v.product} needs attention`,
    body: v.reason ? v.reason : 'Open the listing to see what needs fixing.',
    link: `/farmer/products/${v.id}`,
  }),
  listing_expired: (v) => ({
    title: `${v.product} is off sale`,
    body: 'Every harvest batch is past its date. Add a new harvest to sell again.',
    link: `/farmer/products/${v.id}`,
  }),
  batch_rejected: (v) => ({
    title: `Harvest ${v.code} not approved`,
    body: `Reason: ${v.reason}`,
    link: `/farmer/products/${v.listing}`,
  }),
} satisfies Record<string, Template>;

export type TemplateName = keyof typeof TEMPLATES;

export function render(name: TemplateName, vars: Vars): Rendered {
  return (TEMPLATES[name] as Template)(vars);
}
