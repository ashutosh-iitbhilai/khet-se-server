import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate';
import { limiter } from '../../middleware/rateLimit';
import { asyncHandler } from '../../utils/asyncHandler';
import { mobile } from '../../validators/common';
import { password } from '../../validators/auth.validator';
import { sendAuth, sessionMeta } from '../../controllers/auth.controller';
import * as otp from './service';

/** Per IP, on top of the per-number limits in the service. */
const sendLimiter = limiter({ windowMs: 15 * 60_000, limit: 10, message: 'Too many codes requested. Please try again in a few minutes.' });
const verifyLimiter = limiter({ windowMs: 15 * 60_000, limit: 30, message: 'Too many attempts. Please try again in a few minutes.' });

const email = z.string().trim().toLowerCase().email('Enter a valid email').max(200);
const requestSchema = z.object({ body: z.object({ email }) });
const verifySchema = z.object({
  body: z.object({ email, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') }),
});
const resetSchema = z.object({
  body: z.object({ email, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'), password }),
});
const signupSchema = z.object({
  body: z.object({
    signupToken: z.string().trim().min(20).max(100),
    name: z.string().trim().min(2, 'Name is too short').max(80),
    // Admin accounts are never self-registered.
    role: z.enum(['customer', 'farmer', 'delivery']).default('customer'),
    // Optional: used for delivery calls and order SMS.
    phone: mobile.optional().or(z.literal('').transform(() => undefined)),
  }),
});

/** /api/auth/otp */
const otpRoutes = Router();
otpRoutes.post('/request', sendLimiter, validate(requestSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await otp.requestOtp(req.body.email, req.ip) });
}));
otpRoutes.post('/verify', verifyLimiter, validate(verifySchema), asyncHandler(async (req, res) => {
  const r = await otp.verifyOtp(req.body.email, req.body.code, sessionMeta(req));
  if (r.tokens) return sendAuth(res, 200, r.tokens);
  // New address: no account yet. The client asks for a name and role, then calls /signup.
  res.json({ success: true, data: { needsSignup: true, ...r.signup } });
}));
otpRoutes.post('/signup', verifyLimiter, validate(signupSchema), asyncHandler(async (req, res) => {
  sendAuth(res, 201, await otp.signupWithOtp(req.body, sessionMeta(req)));
}));

// Registering with a password: a code to confirm the email, sent before the account exists.
otpRoutes.post('/register/request', sendLimiter, validate(requestSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await otp.requestOtp(req.body.email, req.ip, 'signup') });
}));

// Forgot password by email code.
otpRoutes.post('/reset/request', sendLimiter, validate(requestSchema), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await otp.requestOtp(req.body.email, req.ip, 'reset') });
}));
otpRoutes.post('/reset', verifyLimiter, validate(resetSchema), asyncHandler(async (req, res) => {
  sendAuth(res, 200, await otp.resetWithOtp(req.body.email, req.body.code, req.body.password, sessionMeta(req)));
}));

export default otpRoutes;
