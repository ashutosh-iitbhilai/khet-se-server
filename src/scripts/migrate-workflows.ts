/**
 * Moves existing farmers, farms, organic certificates and listings onto the workflows, and
 * turns former delivery accounts into customer accounts (admins now deliver). Idempotent: safe to run on every deploy (after db:indexes).
 *
 *   npm run migrate:workflows          # dev (tsx)
 *   npm run migrate:workflows:prod     # compiled (node dist/…)
 */
async function main() {
  const { connectDatabase, disconnectDatabase } = await import('../config/db');
  const { logger } = await import('../utils/logger');
  const { migrateWorkflows } = await import('../modules/farmer-onboarding/migrate');
  const { migrateListings } = await import('../modules/listings/migrate');
  const { migrateDeliveryAccounts } = await import('./migrate-delivery-accounts');
  await connectDatabase();
  try {
    await migrateWorkflows((m) => logger.info(m));
    await migrateListings((m) => logger.info(m));
    await migrateDeliveryAccounts((m) => logger.info(m));
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

export {};
