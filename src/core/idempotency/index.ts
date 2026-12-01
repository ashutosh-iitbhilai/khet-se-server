/**
 * Idempotency for important submissions and decisions.
 *
 * Clients send `Idempotency-Key: <uuid>`. The first request with a key runs; a retry with the
 * same key gets the stored response instead of running twice (double clicks, flaky networks).
 * A retry while the first is still running gets 409 IN_PROGRESS. Failed requests release the key.
 * Requests without the header run normally.
 */
import type { RequestHandler } from 'express';
import { Schema, model, type Types } from 'mongoose';
import { ApiError } from '../../utils/ApiError';

interface IIdempotencyKey {
  user: Types.ObjectId;
  key: string;
  route: string;
  status: 'pending' | 'done';
  responseStatus?: number;
  responseBody?: unknown;
  createdAt: Date;
}

const schema = new Schema<IIdempotencyKey>(
  {
    user: { type: Schema.Types.ObjectId, required: true },
    key: { type: String, required: true },
    route: { type: String, required: true },
    status: { type: String, enum: ['pending', 'done'], required: true },
    responseStatus: Number,
    responseBody: Schema.Types.Mixed,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
schema.index({ user: 1, key: 1 }, { unique: true });
// Keys are kept for a day — long enough for any client retry.
schema.index({ createdAt: 1 }, { expireAfterSeconds: 24 * 3600 });

export const IdempotencyKey = model<IIdempotencyKey>('IdempotencyKey', schema, 'idempotencyKeys');

const KEY_RE = /^[A-Za-z0-9_-]{8,100}$/;

/** Use after `authenticate`. */
export const idempotent: RequestHandler = async (req, res, next) => {
  const key = req.header('Idempotency-Key');
  if (!key || !req.auth) return next();
  if (!KEY_RE.test(key)) return next(ApiError.badRequest('Invalid Idempotency-Key header'));
  const route = `${req.method} ${req.baseUrl}${req.path}`;

  try {
    await IdempotencyKey.create({ user: req.auth.userId, key, route, status: 'pending' });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) return next(err);
    const existing = await IdempotencyKey.findOne({ user: req.auth.userId, key }).lean();
    if (!existing) return next(new ApiError(409, 'IN_PROGRESS', 'This request is already being processed'));
    if (existing.route !== route) return next(new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request'));
    if (existing.status === 'pending') return next(new ApiError(409, 'IN_PROGRESS', 'This request is already being processed'));
    res.setHeader('Idempotent-Replay', 'true');
    return res.status(existing.responseStatus ?? 200).json(existing.responseBody);
  }

  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    const filter = { user: req.auth!.userId, key };
    // Store before responding, so an immediate retry is replayed rather than seen as in progress.
    const store =
      res.statusCode >= 200 && res.statusCode < 300
        ? IdempotencyKey.updateOne(filter, { $set: { status: 'done', responseStatus: res.statusCode, responseBody: body } })
        : // A refused request did not happen, so the client may retry it with the same key.
          IdempotencyKey.deleteOne(filter);
    store.then(
      () => json(body),
      () => json(body),
    );
    return res;
  };
  next();
};
