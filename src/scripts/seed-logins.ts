/**
 * Login profiles for the demo farmers and customers, so you can sign in as them.
 *
 *   npm run seed:logins                 # new random password for every demo profile
 *   DEMO_PASSWORD=... npm run seed:logins   # use this password instead
 *
 * Works on the accounts created by `npm run seed:activity` (email @demo.khetse.test).
 * The list of logins (name, role, mobile, email, password) is written to `.demo-logins.md`
 * in this folder, which git ignores. Development only: refused when NODE_ENV=production.
 *
 * Every profile can also log in with a code by SMS; in development the code is printed in the
 * API log.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';

const DOMAIN = 'demo.khetse.test';
const OUT = path.resolve(__dirname, '../../.demo-logins.md');

/** Readable, meets the password rules (letters and digits, 8+ characters). */
function newPassword() {
  const words = ['Khet', 'Mitti', 'Fasal', 'Bagicha', 'Kisan', 'Sabzi'];
  return `${words[crypto.randomInt(words.length)]}-${crypto.randomInt(1000, 9999)}-${crypto.randomBytes(3).toString('hex')}`;
}

async function main() {
  const { env } = await import('../config/env');
  if (env.NODE_ENV === 'production') throw new Error('seed:logins is for development only');
  const { connectDatabase, disconnectDatabase } = await import('../config/db');
  const { User } = await import('../models/User');
  const { Farmer } = await import('../models/Farmer');
  const { Farm } = await import('../models/Farm');
  const { Address } = await import('../models/Address');
  const { Session } = await import('../models/Session');

  await connectDatabase();
  try {
    const users = await User.find({ email: new RegExp(`@${DOMAIN.replace(/\./g, '\\.')}$`), role: { $in: ['farmer', 'customer'] } }).sort({ role: -1, name: 1 });
    if (!users.length) {
      console.log('No demo farmers or customers found. Run `npm run seed:activity` first, then this again.');
      return;
    }

    const password = process.env.DEMO_PASSWORD || newPassword();
    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) throw new Error('DEMO_PASSWORD needs 8+ characters with a letter and a number');
    const passwordHash = await bcrypt.hash(password, 12);
    const ids = users.map((u) => u._id);
    await User.updateMany({ _id: { $in: ids } }, { $set: { passwordHash, status: 'active' } });
    // Old sessions were signed in with the previous password.
    await Session.updateMany({ user: { $in: ids }, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'password_reset' } });

    const farmers = await Farmer.find({ user: { $in: ids } }, 'user onboardingState').lean();
    const farmerOf = new Map(farmers.map((f) => [String(f.user), f]));
    const farms = await Farm.find({ farmer: { $in: farmers.map((f) => f._id) } }, 'farmer name').lean();
    const farmOf = new Map(farms.map((f) => [String(f.farmer), f.name]));
    const withAddress = new Set((await Address.distinct('user', { user: { $in: ids } })).map(String));

    const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
    const farmerRows = users
      .filter((u) => u.role === 'farmer')
      .map((u) => {
        const f = farmerOf.get(String(u._id));
        return row([u.name, u.phone ?? '', u.email ?? '', f ? (farmOf.get(String(f._id)) ?? '') : '', f?.onboardingState === 'ACTIVE' ? 'Verified, selling' : (f?.onboardingState ?? 'no profile')]);
      });
    const customerRows = users
      .filter((u) => u.role === 'customer')
      .map((u) => row([u.name, u.phone ?? '', u.email ?? '', withAddress.has(String(u._id)) ? 'Yes' : 'No (add one at checkout)']));

    fs.writeFileSync(
      OUT,
      [
        '# Demo logins (local development only)',
        '',
        `Password for every account below: \`${password}\``,
        '',
        'Log in at http://localhost:3000/login with the mobile number (or email) and this password,',
        'or use "Code by SMS": in development the code is printed in the API log.',
        '',
        `## Farmers (${farmerRows.length})`,
        '',
        row(['Name', 'Mobile', 'Email', 'Farm', 'Status']),
        row(['---', '---', '---', '---', '---']),
        ...farmerRows,
        '',
        `## Customers (${customerRows.length})`,
        '',
        row(['Name', 'Mobile', 'Email', 'Saved address']),
        row(['---', '---', '---', '---']),
        ...customerRows,
        '',
        'Regenerate with `npm run seed:logins` (this file is git-ignored).',
        '',
      ].join('\n'),
    );
    console.log(`Login profiles ready: ${farmerRows.length} farmers, ${customerRows.length} customers. Logins written to ${path.relative(process.cwd(), OUT)}`);
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
