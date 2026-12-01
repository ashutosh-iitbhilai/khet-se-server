/**
 * Moves existing farmers, farms and organic certificates onto the onboarding / verification
 * workflows. Idempotent: safe to run on every deploy (after db:indexes).
 *
 *   npm run migrate:workflows          # dev (tsx)
 *   npm run migrate:workflows:prod     # compiled (node dist/…)
 */
async function main() {
  const { connectDatabase, disconnectDatabase } = await import('../config/db');
  const { logger } = await import('../utils/logger');
  const { migrateWorkflows } = await import('../modules/farmer-onboarding/migrate');
  await connectDatabase();
  try {
    await migrateWorkflows((m) => logger.info(m));
  } finally {
    await disconnectDatabase();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

export {};
