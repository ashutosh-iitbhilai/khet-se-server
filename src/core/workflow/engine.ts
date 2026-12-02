/**
 * The one way to change a workflow state.
 *
 *   1. the action must exist from the current state, and the actor's role must be allowed;
 *   2. a reason is enforced where the definition requires one;
 *   3. the domain guard checks business prerequisites;
 *   4. the update is conditional on { state, version } — a concurrent change makes it fail with
 *      409 STALE_STATE instead of silently overwriting (optimistic concurrency);
 *   5. a workflowEvents record and an audit record are written in the same transaction.
 */
import type { ClientSession, Model, Types } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { recordAudit, type Actor } from '../audit';
import { findTransition, type WorkflowDefinition } from './definition';
import { WorkflowEvent } from './models';
import { logger } from '../../utils/logger';

/** What a transition hook receives. `doc` is the entity after the change. */
export interface TransitionEvent {
  workflow: string;
  entityType: string;
  entityId: Types.ObjectId;
  action: string;
  from: string;
  to: string;
  actor: Actor;
  reason?: string;
  doc: Record<string, unknown>;
}
export type TransitionHook = (event: TransitionEvent, session?: ClientSession) => Promise<void>;
const hooks: TransitionHook[] = [];

/**
 * Lets other modules react to state changes (e.g. notifications) without the engine knowing
 * them. Hooks run inside the same transaction, after the event and audit records, so what they
 * write (an outbox row) commits or rolls back with the change. A failing hook is logged and
 * never blocks the transition.
 */
export function onTransition(hook: TransitionHook) {
  hooks.push(hook);
}

export interface TransitionRequest<S extends string, A extends string, D> {
  def: WorkflowDefinition<S, A>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: Model<any>;
  entityType: string;
  id: string | Types.ObjectId;
  action: A;
  actor: Actor;
  reason?: string;
  /** Version the caller last saw. When given, any change since then is a conflict. */
  expectedVersion?: number;
  /** Business prerequisites; throw ApiError to refuse. Receives the current document. */
  guard?: (doc: D) => void | Promise<void>;
  /** Extra fields to $set together with the state (same atomic update). */
  set?: Record<string, unknown>;
  /** Extra fields that depend on the target state (e.g. a mirror flag), in the same atomic update. */
  setFor?: (to: S) => Record<string, unknown>;
  meta?: Record<string, unknown>;
  session?: ClientSession;
}

export interface TransitionResult<S extends string> {
  from: S;
  to: S;
  version: number;
}

export async function transition<S extends string, A extends string, D extends { _id: Types.ObjectId; workflow: { state: S; version: number } }>(
  req: TransitionRequest<S, A, D>,
): Promise<TransitionResult<S>> {
  const { def, model, id, action, actor, session } = req;
  const doc = (await model.findById(id).session(session ?? null).lean()) as D | null;
  if (!doc) throw ApiError.notFound(`${req.entityType} not found`);

  const from = doc.workflow?.state ?? def.initial;
  const version = doc.workflow?.version ?? 0;
  if (req.expectedVersion !== undefined && req.expectedVersion !== version) {
    throw new ApiError(409, 'STALE_STATE', 'Someone else changed this in the meantime. Reload and try again.', { state: from, version });
  }

  const t = findTransition(def, from, action);
  if (!t) {
    throw new ApiError(409, 'INVALID_TRANSITION', `Cannot ${action.replace(/_/g, ' ')} while ${from.toLowerCase().replace(/_/g, ' ')}`, { state: from, action });
  }
  if (!t.roles.includes(actor.role)) throw ApiError.forbidden();
  const reason = req.reason?.trim() || undefined;
  if (t.requiresReason && !reason) {
    throw ApiError.badRequest('Please give a reason', [{ field: 'reason', message: 'A reason is required for this decision' }]);
  }
  if (req.guard) await req.guard(doc);

  const now = new Date();
  const updated = await model.findOneAndUpdate(
    { _id: doc._id, 'workflow.state': from, 'workflow.version': version },
    {
      $set: {
        ...req.set,
        ...req.setFor?.(t.to),
        'workflow.state': t.to,
        'workflow.version': version + 1,
        'workflow.updatedAt': now,
        'workflow.reason': reason ?? null,
      },
    },
    { new: true, session },
  );
  if (!updated) {
    throw new ApiError(409, 'STALE_STATE', 'Someone else changed this in the meantime. Reload and try again.');
  }

  await WorkflowEvent.create(
    [
      {
        workflow: def.id,
        workflowVersion: def.version,
        entityType: req.entityType,
        entityId: doc._id,
        action,
        from,
        to: t.to,
        version: version + 1,
        actor: { id: actor.id, role: actor.role },
        reason,
        meta: req.meta,
      },
    ],
    { session },
  );
  await recordAudit(
    { actor, action: `${req.entityType}.${action}`, entity: { type: req.entityType, id: doc._id }, before: { state: from }, after: { state: t.to }, reason },
    session,
  );
  for (const hook of hooks) {
    try {
      await hook({ workflow: def.id, entityType: req.entityType, entityId: doc._id, action, from, to: t.to, actor, reason, doc: updated.toObject() }, session);
    } catch (err) {
      logger.error(`Workflow hook failed for ${req.entityType} ${String(doc._id)} (${action})`, err);
    }
  }
  return { from, to: t.to, version: version + 1 };
}

/** History of one entity, oldest first. */
export async function history(entityType: string, entityId: string | Types.ObjectId) {
  const rows = await WorkflowEvent.find({ entityType, entityId }).sort({ version: 1 }).populate('actor.id', 'name').lean();
  return rows.map((e) => ({
    action: e.action,
    from: e.from,
    to: e.to,
    version: e.version,
    reason: e.reason,
    actor: { role: e.actor.role, name: (e.actor.id as unknown as { name?: string } | undefined)?.name },
    at: e.createdAt,
  }));
}
