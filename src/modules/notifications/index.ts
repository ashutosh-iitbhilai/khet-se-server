/**
 * Notifications module — the single place Khet Se talks to people.
 *
 * Channels: in-app inbox (always), SMS (time-sensitive, DLT templates), email (when the user
 * has an address). Outside channels go through a transactional outbox with retries.
 * See docs/upgrade/OTP_COD_NOTIFICATIONS.md.
 */
export { Notification, OutboxMessage } from './models';
export { notify, dispatchOutbox, sendOtp, emailDeliverable, inbox, unreadCount, markRead, markAllRead, outboxHealth } from './service';
export { registerNotificationHooks, orderPlaced, orderGroupChanged, deliveryRequested } from './events';
export { smsDeliverable, testSmsOutbox } from './sms';
export { TEMPLATES, type TemplateName } from './templates';
export { default as notificationRoutes } from './routes';
