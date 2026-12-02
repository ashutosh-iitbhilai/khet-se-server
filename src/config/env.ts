import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

/**
 * All environment variables are validated once at boot.
 * The process exits early with a readable message if anything is missing.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  // Address to listen on. 127.0.0.1 keeps the API private when the web server proxies it.
  HOST: z.string().default('0.0.0.0'),
  CLIENT_ORIGINS: z
    .string()
    .default('http://localhost:3000')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),

  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  // Build indexes automatically when the app starts. Defaults to on in development/test and
  // off in production, where `npm run db:indexes` applies index changes as a deploy step.
  MONGO_AUTO_INDEX: z.enum(['true', 'false']).optional(),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  // Short-lived access token (sent with every request) + long-lived, revocable refresh token.
  ACCESS_TOKEN_TTL: z.string().regex(/^\d+[smhd]$/, 'Use a duration like 15m or 1h').default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** @deprecated Replaced by ACCESS_TOKEN_TTL + refresh sessions; ignored if set. */
  JWT_EXPIRES_IN: z.string().optional(),
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // Public URLs: the web app (links in emails, where sign-in lands) and this API (OAuth callback).
  WEB_URL: z.string().url().optional(),
  API_PUBLIC_URL: z.string().url().optional(),

  // Transactional email (login and reset codes, welcome mails). "log" prints emails to the server
  // log in development and drops them in production; "smtp" sends with Nodemailer through any SMTP
  // server (e.g. Gmail with an App Password); "resend" sends through resend.com.
  EMAIL_PROVIDER: z.enum(['log', 'smtp', 'resend']).default('log'),
  EMAIL_API_KEY: z.string().optional().default(''),
  EMAIL_FROM: z.string().default('Khet Se <no-reply@khetse.in>'),
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_USER: z.string().optional().default(''),
  // Gmail App Passwords are shown with spaces; they work either way.
  SMTP_PASS: z.string().optional().default('').transform((v) => v.replace(/\s+/g, '')),
  // Text messages (login OTP and order updates). "log" prints them to the server log in
  // development; in production OTP login is switched off until a real provider is set.
  SMS_PROVIDER: z.enum(['log', 'msg91']).default('log'),
  MSG91_AUTH_KEY: z.string().optional().default(''),
  /** MSG91 flow (DLT-approved template) for the login code; its variable must be named "otp". */
  /** Other DLT templates, "event:templateId,..." (e.g. order_new_farmer:65f...). Unmapped events send no SMS. */
  MSG91_TEMPLATES: z
    .string()
    .default('')
    .transform((v) =>
      Object.fromEntries(
        v.split(',').map((p) => p.split(':').map((x) => x.trim())).filter((p) => p.length === 2 && p[0] && p[1]),
      ) as Record<string, string>,
    ),
  OTP_TTL_MINUTES: z.coerce.number().int().min(2).max(15).default(10),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(240).default(30),

  // "Continue with Google" (OAuth 2.0 web client). Leave empty to hide the button.
  GOOGLE_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(''),

  REDIS_URL: z.string().optional().default(''),
  // Hosts farmers' photo links may point at (comma-separated). Uploads go to Cloudinary.
  ALLOWED_IMAGE_HOSTS: z
    .string()
    .default('res.cloudinary.com,images.unsplash.com,upload.wikimedia.org')
    .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  CLOUDINARY_CLOUD_NAME: z.string().optional().default(''),
  CLOUDINARY_API_KEY: z.string().optional().default(''),
  CLOUDINARY_API_SECRET: z.string().optional().default(''),
  OSRM_URL: z.string().url().default('https://router.project-osrm.org'),
  // Hours a farmer has to accept a new order before it is cancelled and its stock released.
  // A farm or produce photo counts as taken at the farm within this distance of it (metres).
  PHOTO_GEO_MAX_M: z.coerce.number().int().min(100).max(20000).default(1000),
  FARMER_ACCEPT_HOURS: z.coerce.number().min(1).max(168).default(24),
  // Khet Se takes cash on delivery only. Online payment (Razorpay) is offered only when this is
  // "true" AND the keys below are set; the keys alone still let old online orders reconcile.
  ONLINE_PAYMENTS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(''),
  // Road distance via OSRM for the top results. Off by default: the public OSRM demo
  // server is for light use only — point OSRM_URL at your own instance before enabling.
  ROAD_DISTANCE_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  REC_DEFAULT_RADIUS_KM: z.coerce.number().min(1).max(50).default(8),
  REC_MAX_RADIUS_KM: z.coerce.number().min(1).max(100).default(25),
  /**
   * Product categories whose harvest batches need an admin's quality approval before sale
   * (comma-separated, or "all"). Others are self-declared and checked automatically.
   */
  QUALITY_REVIEW_CATEGORIES: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  NOMINATIM_URL: z.string().url().default('https://nominatim.openstreetmap.org'),
  // Nominatim's usage policy requires an identifying User-Agent for your deployment.
  NOMINATIM_USER_AGENT: z.string().min(3).default('KhetSe/0.1 (development)'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('❌ Invalid environment configuration:');
  for (const issue of parsed.error.issues) {
    // eslint-disable-next-line no-console
    console.error(`   • ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = {
  ...parsed.data,
  WEB_URL: (parsed.data.WEB_URL ?? parsed.data.CLIENT_ORIGINS[0] ?? 'http://localhost:3000').replace(/\/$/, ''),
  API_PUBLIC_URL: (parsed.data.API_PUBLIC_URL ?? `http://localhost:${parsed.data.PORT}`).replace(/\/$/, ''),
};
export const googleEnabled = () => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

if (env.EMAIL_PROVIDER === 'smtp' && (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS)) {
  // eslint-disable-next-line no-console
  console.error('❌ SMTP_HOST, SMTP_USER and SMTP_PASS are required when EMAIL_PROVIDER is smtp');
  process.exit(1);
}
if (env.EMAIL_PROVIDER === 'resend' && !env.EMAIL_API_KEY) {
  // eslint-disable-next-line no-console
  console.error('❌ EMAIL_API_KEY (your resend.com key) is required when EMAIL_PROVIDER is resend');
  process.exit(1);
}
if (env.NODE_ENV === 'production' && env.EMAIL_PROVIDER === 'log') {
  // eslint-disable-next-line no-console
  console.warn('⚠️  EMAIL_PROVIDER is "log": password-reset emails will not be sent. Set EMAIL_PROVIDER=resend and EMAIL_API_KEY.');
}

if (env.SMS_PROVIDER === 'msg91' && !env.MSG91_AUTH_KEY) {
  // eslint-disable-next-line no-console
  console.error('❌ MSG91_AUTH_KEY is required when SMS_PROVIDER is msg91');
  process.exit(1);
}

if (env.JWT_EXPIRES_IN) {
  // eslint-disable-next-line no-console
  console.warn('⚠️  JWT_EXPIRES_IN is no longer used. Sessions now use ACCESS_TOKEN_TTL (default 15m) and REFRESH_TOKEN_TTL_DAYS (default 30).');
}
export const isProd = env.NODE_ENV === 'production';
