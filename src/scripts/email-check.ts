/**
 * Checks the email setup without starting the app.
 *
 *   npm run email:check                      # logs in to the SMTP server (sends nothing)
 *   npm run email:check -- you@example.com   # also sends one test email there
 *
 * Works with EMAIL_PROVIDER=smtp (Nodemailer). Prints what failed (login, sender, recipient).
 */
async function main() {
  const { env } = await import('../config/env');
  const { sendEmail, verifySmtp, layout } = await import('../services/email.service');
  const to = process.argv[2];
  console.log(`Provider: ${env.EMAIL_PROVIDER} · From: ${env.EMAIL_FROM}${env.EMAIL_PROVIDER === 'smtp' ? ` · Server: ${env.SMTP_HOST}:${env.SMTP_PORT} as ${env.SMTP_USER}` : ''}`);
  if (env.EMAIL_PROVIDER === 'smtp') {
    await verifySmtp();
    console.log('✅ Logged in to the SMTP server.');
  }
  if (to) {
    await sendEmail({
      to,
      subject: 'Khet Se test email',
      text: 'This is a test email from Khet Se. If you can read it, email works.',
      html: layout({ heading: 'Khet Se test email', paragraphs: ['This is a test email from Khet Se. If you can read it, email works.'] }),
    });
    console.log(`✅ Test email accepted for ${to}. Check the inbox (and spam).`);
  }
}

main().catch((err) => {
  console.error(`❌ ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
