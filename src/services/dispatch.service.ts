/**
 * Delivery dispatch: when a farmer asks Khet Se to deliver, the job is offered to the delivery
 * partners best placed to take it, in widening waves, and the first to accept gets it.
 *
 *   wave 1  the 3 best partners within 5 km of the farm
 *   wave 2  45 s later (or as soon as everyone in wave 1 skipped): the next 5 within 10 km
 *   wave 3  everyone else within 20 km; after that, every 60 s, anyone who has come online nearby
 *
 * "Best" = straight-line km from the partner's live location to the farm, plus 1.5 km for every
 * delivery they are already carrying (so a free partner a little further away wins over a busy
 * one next door). Only approved, online partners whose phone sent a location in the last
 * 3 minutes and who have room for another job are offered.
 *
 * An offer stays open until someone takes the job: later waves only widen the audience, so a
 * partner from wave 1 can still accept during wave 3. Taking the job is one atomic update
 * (status "requested" → "assigned", only if nobody has it yet), so exactly one partner wins;
 * everyone else's offer turns into "taken by another partner".
 */
import { Types, type PipelineStage } from 'mongoose';
import { Delivery, type IDeliveryOffer } from '../models/Delivery';
import { DeliveryPartner } from '../models/DeliveryPartner';
import type { GeoPoint } from '../models/common';
import { distanceM } from '../core/geo';
import { logger } from '../utils/logger';

export const DISPATCH = {
  waves: [
    { size: 3, radiusKm: 5 },
    { size: 5, radiusKm: 10 },
    { size: 50, radiusKm: 20 },
  ],
  waveSeconds: 45,
  /** After the last wave, look again this often for partners who came online nearby. */
  rebroadcastSeconds: 60,
  /** A location older than this means the partner's app is closed or offline. */
  freshLocationMs: 3 * 60_000,
  /** Each job a partner is already carrying counts as this many extra km. */
  loadPenaltyKm: 1.5,
  /** What the partner earns: base + per km farm → customer, at least `min` (₹). */
  payout: { base: 20, perKm: 6, min: 25 },
  /** How long a partner still sees an offer someone else took. */
  takenVisibleMs: 10 * 60_000,
} as const;

export const payoutFor = (tripKm: number) => Math.max(DISPATCH.payout.min, Math.round(DISPATCH.payout.base + DISPATCH.payout.perKm * tripKm));

export const ACTIVE: ('assigned' | 'out_for_delivery')[] = ['assigned', 'out_for_delivery'];

export interface RankedPartner {
  partner: Types.ObjectId;
  distanceKm: number;
  activeJobs: number;
  score: number;
}

/** Partners who could take a job at `pickup`, best first. */
export async function rankPartners(pickup: GeoPoint, radiusKm: number, exclude: Types.ObjectId[] = [], now = new Date()): Promise<RankedPartner[]> {
  const pipeline: PipelineStage[] = [
    {
      $geoNear: {
        near: pickup,
        key: 'lastLocation',
        distanceField: 'distanceM',
        maxDistance: radiusKm * 1000,
        spherical: true,
        query: {
          isOnline: true,
          approvedAt: { $ne: null },
          lastSeenAt: { $gte: new Date(now.getTime() - DISPATCH.freshLocationMs) },
          _id: { $nin: exclude },
        },
      },
    },
    { $limit: 200 },
    { $lookup: { from: 'users', localField: 'user', foreignField: '_id', as: 'u' } },
    { $match: { 'u.status': 'active' } },
    { $project: { distanceM: 1, maxActiveJobs: 1 } },
  ];
  const rows = await DeliveryPartner.aggregate<{ _id: Types.ObjectId; distanceM: number; maxActiveJobs: number }>(pipeline);
  if (!rows.length) return [];
  const loads = await Delivery.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { partner: { $in: rows.map((r) => r._id) }, status: { $in: ACTIVE } } },
    { $group: { _id: '$partner', n: { $sum: 1 } } },
  ]);
  const load = new Map(loads.map((l) => [String(l._id), l.n]));
  return rows
    .map((r) => {
      const activeJobs = load.get(String(r._id)) ?? 0;
      const distanceKm = Math.round(r.distanceM / 100) / 10;
      return { partner: r._id, distanceKm, activeJobs, score: r.distanceM / 1000 + activeJobs * DISPATCH.loadPenaltyKm, full: activeJobs >= (r.maxActiveJobs ?? 3) };
    })
    .filter((r) => !r.full)
    .sort((a, b) => a.score - b.score)
    .map(({ full: _full, ...r }) => r);
}

/**
 * Sends the next wave of offers for a job if it is due (or now, with `force`). Safe to call from
 * several places at once: each wave is claimed with a compare-and-set on the wave number.
 * Returns the partners offered.
 */
export async function dispatch(jobId: Types.ObjectId | string, opts: { force?: boolean; now?: Date } = {}): Promise<Types.ObjectId[]> {
  const now = opts.now ?? new Date();
  const last = DISPATCH.waves.length - 1;
  for (let guard = 0; guard <= DISPATCH.waves.length; guard++) {
    const job = await Delivery.findById(jobId, 'status partner mode wave nextWaveAt offers pickupLocation').lean();
    if (!job || job.mode !== 'partner' || job.status !== 'requested' || job.partner || !job.pickupLocation) return [];
    if (!opts.force && job.nextWaveAt && job.nextWaveAt > now) return [];

    const wave = Math.min(job.wave, last);
    const nextIn = (job.wave + 1 > last ? DISPATCH.rebroadcastSeconds : DISPATCH.waveSeconds) * 1000;
    const claimed = await Delivery.findOneAndUpdate(
      { _id: job._id, status: 'requested', partner: null, wave: job.wave, nextWaveAt: job.nextWaveAt ?? null },
      { $set: { wave: Math.min(job.wave + 1, DISPATCH.waves.length), nextWaveAt: new Date(now.getTime() + nextIn) } },
    );
    if (!claimed) return []; // another caller sent this wave

    const { size, radiusKm } = DISPATCH.waves[wave]!;
    const ranked = await rankPartners(job.pickupLocation, radiusKm, job.offers.map((o) => o.partner), now);
    const picks = ranked.slice(0, size);
    if (picks.length) {
      const offers: IDeliveryOffer[] = picks.map((p) => ({ partner: p.partner, wave, at: now, distanceKm: p.distanceKm, response: null }));
      await Delivery.updateOne({ _id: job._id, status: 'requested', partner: null }, { $push: { offers: { $each: offers } } });
      logger.info(`Delivery ${job._id}: wave ${wave + 1} offered to ${picks.length} partner(s)`);
      return picks.map((p) => p.partner);
    }
    // Nobody in this circle: go straight on to the wider one.
    if (job.wave >= last) return [];
    opts = { ...opts, force: true };
  }
  return [];
}

/** Background sweep: sends every wave that is due. */
export async function dispatchDue(now = new Date()) {
  const due = await Delivery.find(
    { mode: 'partner', status: 'requested', partner: null, $or: [{ nextWaveAt: null }, { nextWaveAt: { $lte: now } }] },
    '_id',
  )
    .limit(200)
    .lean();
  let offered = 0;
  for (const d of due) offered += (await dispatch(d._id, { now })).length;
  return { jobs: due.length, offered };
}

/**
 * A partner just came online (or moved): offer them right away any waiting job near them that
 * has already gone through every wave, instead of making them wait for the next sweep.
 */
export async function offerWaitingJobsTo(partnerId: Types.ObjectId, at: GeoPoint, now = new Date()) {
  const jobs = await Delivery.aggregate<{ _id: Types.ObjectId; distanceM: number }>([
    {
      $geoNear: {
        near: at,
        key: 'pickupLocation',
        distanceField: 'distanceM',
        maxDistance: DISPATCH.waves[DISPATCH.waves.length - 1]!.radiusKm * 1000,
        spherical: true,
        query: { mode: 'partner', status: 'requested', partner: null, wave: { $gte: DISPATCH.waves.length }, 'offers.partner': { $ne: partnerId } },
      },
    },
    { $limit: 20 },
    { $project: { distanceM: 1 } },
  ]);
  for (const j of jobs) {
    await Delivery.updateOne(
      { _id: j._id, status: 'requested', partner: null, 'offers.partner': { $ne: partnerId } },
      { $push: { offers: { partner: partnerId, wave: DISPATCH.waves.length - 1, at: now, distanceKm: Math.round(j.distanceM / 100) / 10, response: null } } },
    );
  }
  return jobs.length;
}

/**
 * After a skip: if everyone offered so far has answered (and nobody took it), widen at once
 * rather than waiting out the wave.
 */
export async function afterSkip(jobId: Types.ObjectId | string) {
  const job = await Delivery.findById(jobId, 'status partner offers').lean();
  if (!job || job.status !== 'requested' || job.partner) return;
  if (job.offers.every((o) => o.response !== null)) await dispatch(jobId, { force: true });
}

/** Straight-line km between two points, one decimal. */
export const kmBetween = (a: GeoPoint, b: GeoPoint) =>
  Math.round(distanceM({ lng: a.coordinates[0], lat: a.coordinates[1] }, { lng: b.coordinates[0], lat: b.coordinates[1] }) / 100) / 10;
