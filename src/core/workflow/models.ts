import { Schema, model, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';
import type { WorkflowDefinition } from './definition';

/** Mongoose sub-schema for `workflow: { state, version, updatedAt, reason }` on any entity. */
export function workflowField(def: WorkflowDefinition) {
  return {
    state: { type: String, enum: def.states as string[], default: def.initial, required: true },
    version: { type: Number, default: 0, min: 0 },
    updatedAt: { type: Date, default: () => new Date() },
    reason: { type: String, trim: true, maxlength: 1000 },
  };
}

/**
 * Append-only history of every state change, for every workflow-managed entity.
 * One document per transition (never an embedded, unbounded array on the entity).
 */
export interface IWorkflowEvent {
  workflow: string;
  workflowVersion: number;
  entityType: string;
  entityId: Types.ObjectId;
  action: string;
  from: string;
  to: string;
  /** Entity version after the transition. */
  version: number;
  actor: { id?: Types.ObjectId; role: string };
  reason?: string;
  meta?: Record<string, unknown>;
  createdAt: Date;
}

const workflowEventSchema = new Schema<IWorkflowEvent>(
  {
    workflow: { type: String, required: true },
    workflowVersion: { type: Number, required: true },
    entityType: { type: String, required: true },
    entityId: { type: Schema.Types.ObjectId, required: true },
    action: { type: String, required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    version: { type: Number, required: true },
    actor: { id: { type: Schema.Types.ObjectId, ref: 'User' }, role: { type: String, required: true } },
    reason: { type: String, maxlength: 1000 },
    meta: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false }, toJSON: jsonTransform },
);
// History of one entity, newest first. The unique version index makes a lost race impossible to record twice.
workflowEventSchema.index({ entityType: 1, entityId: 1, version: 1 }, { unique: true });
workflowEventSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

export const WorkflowEvent = model<IWorkflowEvent>('WorkflowEvent', workflowEventSchema, 'workflowEvents');
