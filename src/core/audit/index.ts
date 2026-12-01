/**
 * Audit engine: who did what to which entity, when, why, and the values before and after.
 * Append-only. Written in the same transaction as the change it describes.
 */
import { Schema, model, type ClientSession, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';

export interface Actor {
  id?: string | Types.ObjectId;
  role: string;
}

export interface IAuditLog {
  actor: { id?: Types.ObjectId; role: string };
  action: string;
  entity: { type: string; id: Types.ObjectId };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  createdAt: Date;
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    actor: { id: { type: Schema.Types.ObjectId, ref: 'User' }, role: { type: String, required: true } },
    action: { type: String, required: true },
    entity: { type: { type: String, required: true }, id: { type: Schema.Types.ObjectId, required: true } },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    reason: { type: String, maxlength: 1000 },
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: jsonTransform },
);
auditLogSchema.index({ 'entity.type': 1, 'entity.id': 1, createdAt: -1 });
auditLogSchema.index({ 'actor.id': 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

export const AuditLog = model<IAuditLog>('AuditLog', auditLogSchema, 'auditLogs');

export interface AuditInput {
  actor: Actor;
  action: string;
  entity: { type: string; id: string | Types.ObjectId };
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
}

export async function recordAudit(input: AuditInput, session?: ClientSession) {
  await AuditLog.create(
    [
      {
        actor: { id: input.actor.id, role: input.actor.role },
        action: input.action,
        entity: input.entity,
        before: input.before,
        after: input.after,
        reason: input.reason,
      },
    ],
    { session },
  );
}

/** Only the keys whose values differ — keeps audit records small and readable. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
      b[k] = before[k];
      a[k] = after[k];
    }
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}

export async function auditTrail(entityType: string, entityId: string, limit = 50) {
  return AuditLog.find({ 'entity.type': entityType, 'entity.id': entityId }).sort({ createdAt: -1 }).limit(limit).lean();
}
