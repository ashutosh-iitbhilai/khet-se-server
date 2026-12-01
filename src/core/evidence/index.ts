/**
 * Evidence & document management.
 *
 * Files go straight from the browser to private object storage (signed upload); MongoDB keeps
 * only metadata: storage key, type, size, checksum, uploader, time. Records are never
 * overwritten — a replacement is a new record that `supersedes` the old one. Files are read
 * through short-lived signed links, after an access check.
 *
 * Storage adapter: Cloudinary "private" delivery (already used by the app; no new infrastructure).
 * Swap `storage` for S3 / MinIO by implementing the same three functions.
 * Without storage configured, an https link can be registered instead (development / fallback).
 */
import crypto from 'crypto';
import { Schema, model, type ClientSession, type Types } from 'mongoose';
import { env } from '../../config/env';
import { jsonTransform } from '../../models/common';
import { ApiError } from '../../utils/ApiError';
import { imageRef } from '../../validators/common';

export const DOCUMENT_KINDS = ['identity', 'certificate', 'farm-photo', 'product-photo', 'inspection-photo', 'other'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const FORMATS = ['jpg', 'jpeg', 'png', 'webp', 'pdf'];

export interface IDocument {
  _id: Types.ObjectId;
  owner: Types.ObjectId;
  kind: DocumentKind;
  storage: 'cloudinary-private' | 'external';
  key: string;
  format?: string;
  bytes?: number;
  /** MD5 reported by the storage (Cloudinary etag). Used for duplicate detection. */
  checksum?: string;
  url?: string;
  supersedes?: Types.ObjectId;
  capturedAt?: Date;
  createdAt: Date;
}

const documentSchema = new Schema<IDocument>(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: DOCUMENT_KINDS, required: true },
    storage: { type: String, enum: ['cloudinary-private', 'external'], required: true },
    key: { type: String, required: true },
    format: String,
    bytes: Number,
    checksum: String,
    url: String,
    supersedes: { type: Schema.Types.ObjectId, ref: 'Document' },
    capturedAt: Date,
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: jsonTransform },
);
documentSchema.index({ owner: 1, kind: 1, createdAt: -1 });
documentSchema.index({ checksum: 1 }, { sparse: true });

export const DocumentRecord = model<IDocument>('Document', documentSchema, 'documents');

// ─── Storage adapter (Cloudinary private) ────────────────────────────────────

export const storageEnabled = () => Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);

/** Cloudinary signature: sorted `k=v` pairs joined by `&`, then the secret, SHA-1. */
const sign = (params: Record<string, string | number>) =>
  crypto
    .createHash('sha1')
    .update(
      Object.keys(params)
        .sort()
        .map((k) => `${k}=${params[k]}`)
        .join('&') + env.CLOUDINARY_API_SECRET,
    )
    .digest('hex');

const storage = {
  uploadParams(kind: DocumentKind, ownerId: string) {
    const params: Record<string, string | number> = {
      folder: `khet-se/private/${kind}/${ownerId}`,
      timestamp: Math.round(Date.now() / 1000),
      type: 'private',
      allowed_formats: FORMATS.join(','),
    };
    return { uploadUrl: `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`, apiKey: env.CLOUDINARY_API_KEY, signature: sign(params), maxBytes: MAX_DOCUMENT_BYTES, ...params };
  },
  /** Checks that an upload result really came from our storage (Cloudinary signs its responses). */
  verifyUpload(u: { public_id: string; version: number; signature: string }) {
    const expected = crypto.createHash('sha1').update(`public_id=${u.public_id}&version=${u.version}${env.CLOUDINARY_API_SECRET}`).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(u.signature).padEnd(expected.length).slice(0, expected.length)));
  },
  /** A download link valid for `ttlSeconds`. */
  signedReadUrl(key: string, format: string, ttlSeconds = 600) {
    const timestamp = Math.round(Date.now() / 1000);
    const params = { public_id: key, format, type: 'private', timestamp, expires_at: timestamp + ttlSeconds };
    const qs = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), api_key: env.CLOUDINARY_API_KEY, signature: sign(params) });
    return `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/download?${qs}`;
  },
};

// ─── Service ─────────────────────────────────────────────────────────────────

export function uploadConfig(kind: DocumentKind, ownerId: string) {
  if (!storageEnabled()) {
    throw new ApiError(503, 'UPLOADS_DISABLED', 'File uploads are not configured on this server. Give an https link instead.');
  }
  return storage.uploadParams(kind, ownerId);
}

export type RegisterInput =
  | { kind: DocumentKind; upload: { public_id: string; version: number; signature: string; format: string; bytes: number; etag?: string; type?: string }; supersedes?: string; capturedAt?: Date }
  | { kind: DocumentKind; url: string; supersedes?: string; capturedAt?: Date };

export async function registerDocument(ownerId: string, input: RegisterInput, session?: ClientSession) {
  let fields: Partial<IDocument>;
  if ('upload' in input) {
    if (!storageEnabled()) throw new ApiError(503, 'UPLOADS_DISABLED', 'File uploads are not configured on this server');
    const u = input.upload;
    if (!storage.verifyUpload(u)) throw ApiError.badRequest('This upload could not be verified. Please upload the file again.');
    if (u.type && u.type !== 'private') throw ApiError.badRequest('Documents must be uploaded privately');
    if (!u.public_id.startsWith(`khet-se/private/${input.kind}/${ownerId}/`)) throw ApiError.forbidden('This file belongs to another upload');
    if (!FORMATS.includes(u.format.toLowerCase())) throw ApiError.badRequest('Use a JPG, PNG, WebP or PDF file');
    if (u.bytes > MAX_DOCUMENT_BYTES) throw ApiError.badRequest('Files must be 10 MB or smaller');
    fields = { storage: 'cloudinary-private', key: u.public_id, format: u.format.toLowerCase(), bytes: u.bytes, checksum: u.etag };
  } else {
    if (!/^https:\/\//.test(input.url)) throw ApiError.badRequest('Give an https link');
    if (input.kind.endsWith('photo') && !imageRef.safeParse(input.url).success) throw ApiError.badRequest('Images must come from an allowed image host');
    fields = { storage: 'external', key: input.url, url: input.url };
  }
  if (input.supersedes) {
    const prev = await DocumentRecord.findOne({ _id: input.supersedes, owner: ownerId }).session(session ?? null);
    if (!prev) throw ApiError.badRequest('The document being replaced was not found');
  }
  const [doc] = await DocumentRecord.create([{ ...fields, owner: ownerId, kind: input.kind, supersedes: input.supersedes, capturedAt: input.capturedAt }], { session });
  return doc;
}

/** Resolves a form value (document id or https link) to a document id, registering links. */
export async function resolveDocumentRef(ownerId: string, kind: DocumentKind, value: string, session?: ClientSession): Promise<Types.ObjectId> {
  if (/^[a-f0-9]{24}$/.test(value)) {
    const doc = await DocumentRecord.findOne({ _id: value, owner: ownerId }).session(session ?? null);
    if (!doc) throw ApiError.badRequest('Document not found', [{ field: 'document', message: 'Upload the file again' }]);
    return doc._id;
  }
  const existing = await DocumentRecord.findOne({ owner: ownerId, kind, storage: 'external', key: value }).session(session ?? null);
  if (existing) return existing._id;
  return (await registerDocument(ownerId, { kind, url: value }, session))._id;
}

/** Owner or a reviewer may read. Returns a short-lived link. */
export async function readUrl(id: string, viewer: { userId: string; role: string }) {
  const doc = await DocumentRecord.findById(id).lean();
  if (!doc) throw ApiError.notFound('Document not found');
  const reviewer = viewer.role === 'admin' || viewer.role === 'inspector';
  if (!reviewer && String(doc.owner) !== viewer.userId) throw ApiError.forbidden();
  if (doc.storage === 'external') return doc.url!;
  return storage.signedReadUrl(doc.key, doc.format ?? 'jpg');
}

/** Link that reviewers' screens can open (redirects to a fresh signed URL). */
export const viewPath = (id: string | Types.ObjectId) => `${env.API_PUBLIC_URL.replace(/\/$/, '')}/api/documents/${id}/view`;

export async function summary(ids: (Types.ObjectId | string | undefined)[]) {
  const docs = await DocumentRecord.find({ _id: { $in: ids.filter(Boolean) } }).lean();
  return docs.map((d) => ({ id: String(d._id), kind: d.kind, format: d.format, bytes: d.bytes, storage: d.storage, viewUrl: d.storage === 'external' ? d.url : viewPath(d._id), uploadedAt: d.createdAt }));
}
