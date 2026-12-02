/**
 * Sends one test email through the configured provider, without starting the app.
 *
 *   npm run email:check -- you@example.com
 *
 * With Resend before a domain is verified, only the Resend account's own address can receive.
 */
async function main() {
  const { env } = await import('../config/env');
  const { sendEmail, layout } = await import('../services/email.service');
  const { connectDatabase } = await import('../config/db');
  await connectDatabase(); // the attempt is written to the email log
  const to = process.argv[2];
  console.log(`Provider: ${env.EMAIL_PROVIDER} · From: ${env.EMAIL_FROM}`);
  if (!to) throw new Error('Give an address: npm run email:check -- you@example.com');
  await sendEmail({
    to,
    kind: 'test',
    subject: 'Khet Se test email',
    text: 'This is a test email from Khet Se. If you can read it, email works.',
    html: layout({ heading: 'Khet Se test email', paragraphs: ['This is a test email from Khet Se. If you can read it, email works.'] }),
  });
  console.log(`✅ Accepted for ${to}. Check the inbox (and spam).`);
  const { disconnectDatabase } = await import('../config/db');
  await disconnectDatabase().catch(() => undefined);
}

main().catch((err) => {
  console.error(`❌ ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
