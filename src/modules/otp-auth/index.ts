/** Login, sign-up and forgot password with a one-time code by email. See docs/upgrade/OTP_COD_NOTIFICATIONS.md. */
export { OtpChallenge, type OtpPurpose } from './model';
export { requestOtp, verifyOtp, signupWithOtp, resetWithOtp, otpAvailable, OTP } from './service';
export { default as otpRoutes } from './routes';
