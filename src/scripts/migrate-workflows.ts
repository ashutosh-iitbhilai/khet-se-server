/**
 * Moves existing farmers, farms, organic certificates and listings onto the workflows.
 * Idempotent: safe to run on every deploy (after db:indexes). (It no longer touches delivery
 * accounts: delivery partners are a role again, see docs/DELIVERY_PARTNERS.md.)
 *
 *   npm run migrate:workflows          # dev (tsx)
 *   npm run migrate:workflows:prod     # compiled (node dist/…)
 */
async function main() {
  const { connectDatabase, disconnectDatabase } = await import('../config/db');
  const { logger } = await import('../utils/logger');
  const { migrateWorkflows } = await import('../modules/farmer-onboarding/migrate');
  const { migrateListings } = await import('../modules/listings/migrate');
  await connectDatabase();
  try {
    await migrateWorkflows((m) => logger.info(m));
    await migrateListings((m) => logger.info(m));
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

export {};
