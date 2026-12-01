/**
 * SMS channel. Providers sit behind one function, so adding another (Fast2SMS, Twilio...) means
 * one more `case` here and nothing else.
 *
 * Indian SMS must use DLT-registered templates, so a message is a template id plus variables,
 * not free text. Events without a configured template are skipped (they still reach the
 * in-app inbox).
 */
import { env, isProd } from '../../config/env';
import { logger } from '../../utils/logger';

export interface Sms {
  to: string;
  /** Template name ("otp", "order_new_farmer"...). */
  template: string;
  vars: Record<string, string>;
  /** Readable text: used by the log provider and stored in the outbox. */
  text: string;
}

/** Messages "sent" with the log provider under NODE_ENV=test, for assertions. */
export const testSmsOutbox: Sms[] = [];

/** Whether real text messages can be delivered (anything other than the log provider). */
export const smsDeliverable = () => env.SMS_PROVIDER !== 'log';

/** Whether this event has a way to be sent at all. */
export function smsTemplateAvailable(template: string) {
  if (env.SMS_PROVIDER === 'log') return true;
  if (template === 'otp') return Boolean(env.MSG91_OTP_TEMPLATE_ID);
  return Boolean(env.MSG91_TEMPLATES[template]);
}

const TIMEOUT_MS = 10_000;

/** Sends one text message now. Throws on failure; the caller decides about retries. */
export const sendSms = (sms: Sms) => smsTransport.send(sms);

/** Replaceable in tests (e.g. to simulate a provider outage). */
export const smsTransport = { send: deliverSms };

async function deliverSms(sms: Sms): Promise<void> {
  switch (env.SMS_PROVIDER) {
    case 'msg91': {
      const templateId = sms.template === 'otp' ? env.MSG91_OTP_TEMPLATE_ID : env.MSG91_TEMPLATES[sms.template];
      if (!templateId) throw new Error(`No MSG91 template for "${sms.template}"`);
      const res = await fetch('https://control.msg91.com/api/v5/flow', {
        method: 'POST',
        headers: { authkey: env.MSG91_AUTH_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ template_id: templateId, short_url: '0', recipients: [{ mobiles: `91${sms.to}`, ...sms.vars }] }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const body = await res.text();
      if (!res.ok || /"type"\s*:\s*"error"/.test(body)) throw new Error(`MSG91 responded ${res.status}: ${body.slice(0, 200)}`);
      return;
    }
    default:
      if (env.NODE_ENV === 'test') testSmsOutbox.push(sms);
      // Never write login codes into production logs.
      else if (isProd) logger.warn(`SMS not sent (SMS_PROVIDER=log): ${sms.template}`);
      else logger.info(`📱 SMS to ${sms.to} — ${sms.text}`);
  }
}
