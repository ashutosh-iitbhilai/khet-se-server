/**
 * In-process background jobs. Each job is safe to run on several API instances at once
 * (every state change it makes is an atomic conditional update), so no distributed lock
 * is needed. Move to a queue (BullMQ on Redis) when jobs grow beyond simple sweeps.
 */
import { expireUnacceptedGroups, expireUnpaidOrders } from '../services/order/order.service';
import { reconcilePendingPayments } from '../services/payments/payment.service';
import { findReservationDrift } from '../services/order/reservation-audit.service';
import { logger } from '../utils/logger';
import { expireCertificates } from '../modules/farmer-onboarding';
import { expireBatches } from '../modules/listings';
import { dispatchOutbox } from '../modules/notifications';
import { dispatchDue } from '../services/dispatch.service';

interface Job {
  name: string;
  everyMs: number;
  run: () => Promise<unknown>;
}

const JOBS: Job[] = [
  {
    // Delivery offers: the next, wider wave for jobs nobody has taken yet.
    name: 'dispatch-deliveries',
    everyMs: 10_000,
    run: async () => {
      const r = await dispatchDue();
      if (r.offered) logger.info(`Offered ${r.offered} delivery job(s) to more partners`);
    },
  },
  {
    // SMS and email from the notifications outbox, with retries.
    name: 'dispatch-notifications',
    everyMs: 15_000,
    run: async () => {
      const r = await dispatchOutbox();
      if (r.failed) logger.warn(`${r.failed} notification(s) could not be sent after every retry`);
    },
  },
  {
    name: 'expire-unpaid-orders',
    everyMs: 60_000,
    run: async () => {
      const r = await expireUnpaidOrders();
      if (r.groupsCancelled) logger.info(`Released stock for ${r.groupsCancelled} unpaid order group(s)`);
      if (r.recovered) logger.warn(`Recovered ${r.recovered} paid order(s) whose payment never reported back`);
    },
  },
  {
    name: 'expire-unaccepted-orders',
    everyMs: 5 * 60_000,
    run: async () => {
      const r = await expireUnacceptedGroups();
      if (r.groupsCancelled) logger.info(`Cancelled ${r.groupsCancelled} order group(s) farmers did not confirm in time`);
    },
  },
  {
    // Report-only: repairs are a deliberate operator action (npm run reservations:check -- --fix).
    name: 'check-reserved-stock',
    everyMs: 60 * 60_000,
    run: async () => {
      const drift = await findReservationDrift();
      if (drift.length) logger.warn(`Reserved stock is out of step with open orders on ${drift.length} listing(s); run reservations:check`, drift.slice(0, 5));
    },
  },
  {
    // Organic badges must drop the moment a certificate's validity ends.
    name: 'expire-certificates',
    everyMs: 60 * 60_000,
    run: async () => {
      const n = await expireCertificates();
      if (n) logger.info(`Marked ${n} organic certificate(s) as expired`);
    },
  },
  {
    // Batches past their date leave sale; their listings move to the next in-date batch or expire.
    name: 'expire-batches',
    everyMs: 60 * 60_000,
    run: async () => {
      const n = await expireBatches();
      if (n) logger.info(`Expired ${n} harvest batch(es)`);
    },
  },
  {
    name: 'reconcile-payments',
    everyMs: 5 * 60_000,
    run: async () => {
      const r = await reconcilePendingPayments();
      if (r.recovered) logger.warn(`Reconciled ${r.recovered} payment(s) that never reported back`);
    },
  },
];

const timers: NodeJS.Timeout[] = [];

export function startJobs() {
  for (const job of JOBS) {
    let running = false;
    const tick = async () => {
      if (running) return; // never overlap a slow run with the next tick
      running = true;
      try {
        await job.run();
      } catch (err) {
        logger.error(`Job ${job.name} failed`, err);
      } finally {
        running = false;
      }
    };
    timers.push(setInterval(tick, job.everyMs).unref());
  }
  logger.info(`Background jobs started: ${JOBS.map((j) => j.name).join(', ')}`);
}

export function stopJobs() {
  timers.splice(0).forEach(clearInterval);
}
