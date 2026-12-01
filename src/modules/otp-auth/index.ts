/** Login and sign-up with a one-time SMS code. See docs/upgrade/OTP_COD_NOTIFICATIONS.md. */
export { OtpChallenge } from './model';
export { requestOtp, verifyOtp, signupWithOtp, otpAvailable, OTP } from './service';
export { default as otpRoutes } from './routes';
