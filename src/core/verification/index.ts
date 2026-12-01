/**
 * Verification engine: review cases for any subject that has a workflow (an application,
 * a farm, a certificate, a quality inspection…).
 *
 * A domain registers a *subject type*: how to load it for a reviewer, which workflow governs
 * it, and what to do after a decision. Reviewers then work from one queue: claim a case,
 * decide (any action the workflow allows the reviewer), see the full history.
 */
import { Schema, model, type ClientSession, type Model, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';
import { ApiError } from '../../utils/ApiError';
import { withTransaction } from '../../utils/transaction';
import { recordAudit, type Actor } from '../audit';
import { availableActions, history, transition, type WorkflowDefinition } from '../workflow';

export interface IVerificationCase {
  _id: Types.ObjectId;
  subject: { type: string; id: Types.ObjectId };
  /** The user the subject belongs to (applicant / farmer). */
  owner: Types.ObjectId;
  title: string;
  status: 'OPEN' | 'CLOSED';
  assignee?: Types.ObjectId;
  assignedAt?: Date;
  openedAt: Date;
  closedAt?: Date;
  /** How many times this subject has been opened for review (resubmissions). */
  round: number;
  lastDecision?: { action: string; reason?: string; by: Types.ObjectId; at: Date };
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const caseSchema = new Schema<IVerificationCase>(
  {
    subject: { type: { type: String, required: true }, id: { type: Schema.Types.ObjectId, required: true } },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, maxlength: 200 },
    status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'OPEN' },
    assignee: { type: Schema.Types.ObjectId, ref: 'User' },
    assignedAt: Date,
    openedAt: { type: Date, default: () => new Date() },
    closedAt: Date,
    round: { type: Number, default: 1 },
    lastDecision: { action: String, reason: String, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: Date },
    version: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: jsonTransform },
);
// One case per subject; reopened on resubmission. Queue: open cases, oldest first.
caseSchema.index({ 'subject.type': 1, 'subject.id': 1 }, { unique: true });
caseSchema.index({ status: 1, 'subject.type': 1, openedAt: 1 });
caseSchema.index({ assignee: 1, status: 1 });

export const VerificationCase = model<IVerificationCase>('VerificationCase', caseSchema, 'verificationCases');

export interface SubjectType {
  type: string;
  label: string;
  workflow: WorkflowDefinition;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: Model<any>;
  /** Everything a reviewer needs to decide (documents, locations, answers). */
  describe: (id: Types.ObjectId) => Promise<Record<string, unknown>>;
  /** Called in the decision's transaction, after the transition. */
  afterDecision?: (id: Types.ObjectId, action: string, actor: Actor, session?: ClientSession) => Promise<void>;
  /** Business prerequisites for an action (throw ApiError to refuse). */
  guard?: (doc: Record<string, unknown>, action: string) => void | Promise<void>;
}

const subjects = new Map<string, SubjectType>();
export function registerSubject(s: SubjectType) {
  subjects.set(s.type, s);
}
function subjectOf(type: string) {
  const s = subjects.get(type);
  if (!s) throw new Error(`Unknown verification subject ${type}`);
  return s;
}

/** Opens (or reopens) the review case for a subject. Idempotent while open. */
export async function openCase(subject: { type: string; id: Types.ObjectId }, owner: Types.ObjectId | string, title: string, session?: ClientSession) {
  const existing = await VerificationCase.findOne({ 'subject.type': subject.type, 'subject.id': subject.id }).session(session ?? null);
  if (existing?.status === 'OPEN') return existing;
  if (existing) {
    return VerificationCase.findByIdAndUpdate(
      existing._id,
      { $set: { status: 'OPEN', openedAt: new Date(), title }, $unset: { closedAt: 1, assignee: 1, assignedAt: 1 }, $inc: { round: 1, version: 1 } },
      { new: true, session },
    );
  }
  const [created] = await VerificationCase.create([{ subject, owner, title }], { session });
  return created;
}

/** Closes a subject's case when its workflow leaves the review states. */
async function syncCaseStatus(c: IVerificationCase, state: string, session?: ClientSession) {
  const s = subjectOf(c.subject.type);
  const inReview = (s.workflow.reviewStates ?? []).includes(state);
  if (!inReview && c.status === 'OPEN') {
    await VerificationCase.updateOne({ _id: c._id }, { $set: { status: 'CLOSED', closedAt: new Date() }, $inc: { version: 1 } }, { session });
  }
}

export interface CaseQuery {
  status?: 'OPEN' | 'CLOSED';
  type?: string;
  assignee?: string;
  page: number;
  limit: number;
}

export async function listCases(q: CaseQuery) {
  const filter: Record<string, unknown> = { status: q.status ?? 'OPEN' };
  if (q.type) filter['subject.type'] = q.type;
  if (q.assignee) filter.assignee = q.assignee;
  const [rows, total] = await Promise.all([
    VerificationCase.find(filter)
      .sort({ openedAt: 1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .populate<{ owner: { name: string; phone?: string } }>('owner', 'name phone')
      .populate<{ assignee?: { name: string } }>('assignee', 'name')
      .lean(),
    VerificationCase.countDocuments(filter),
  ]);
  const items = await Promise.all(
    rows.map(async (c) => {
      const s = subjectOf(c.subject.type);
      const doc = await s.model.findById(c.subject.id, 'workflow').lean<{ workflow?: { state: string; version: number } }>();
      return {
        id: String(c._id),
        subject: { type: c.subject.type, id: String(c.subject.id), label: s.label },
        title: c.title,
        owner: c.owner ? { name: c.owner.name, phone: c.owner.phone } : undefined,
        status: c.status,
        state: doc?.workflow?.state,
        assignee: c.assignee ? { name: c.assignee.name } : undefined,
        openedAt: c.openedAt,
        round: c.round,
      };
    }),
  );
  return { items, meta: { page: q.page, limit: q.limit, total, pages: Math.max(1, Math.ceil(total / q.limit)) } };
}

export async function getCase(id: string, role: string) {
  const c = await VerificationCase.findById(id).populate<{ owner: { name: string; phone?: string; email?: string } }>('owner', 'name phone email').populate<{ assignee?: { _id: Types.ObjectId; name: string } }>('assignee', 'name').lean();
  if (!c) throw ApiError.notFound('Case not found');
  const s = subjectOf(c.subject.type);
  const doc = await s.model.findById(c.subject.id, 'workflow').lean<{ workflow: { state: string; version: number; reason?: string } }>();
  if (!doc) throw ApiError.notFound('The item under review no longer exists');
  return {
    id: String(c._id),
    subject: { type: c.subject.type, id: String(c.subject.id), label: s.label, state: doc.workflow.state, version: doc.workflow.version, reason: doc.workflow.reason },
    title: c.title,
    status: c.status,
    round: c.round,
    owner: c.owner,
    assignee: c.assignee ? { id: String(c.assignee._id), name: c.assignee.name } : undefined,
    openedAt: c.openedAt,
    closedAt: c.closedAt,
    details: await s.describe(c.subject.id),
    actions: availableActions(s.workflow, doc.workflow.state, role),
    history: await history(c.subject.type, c.subject.id),
  };
}

/** Claims a case. Two reviewers cannot hold the same case; `force` takes it over (admins). */
export async function assign(id: string, actor: Actor & { id: string }, force = false) {
  const filter: Record<string, unknown> = { _id: id, status: 'OPEN' };
  if (!force) filter.$or = [{ assignee: { $exists: false } }, { assignee: null }, { assignee: actor.id }];
  const c = await VerificationCase.findOneAndUpdate(filter, { $set: { assignee: actor.id, assignedAt: new Date() }, $inc: { version: 1 } }, { new: true });
  if (!c) {
    const exists = await VerificationCase.findById(id).populate<{ assignee?: { name: string } }>('assignee', 'name').lean();
    if (!exists) throw ApiError.notFound('Case not found');
    if (exists.status !== 'OPEN') throw new ApiError(409, 'CASE_CLOSED', 'This case is already closed');
    throw new ApiError(409, 'CASE_ASSIGNED', `${exists.assignee?.name ?? 'Another reviewer'} is already reviewing this case`);
  }
  // Claiming a freshly submitted item moves it to "under review", so the applicant sees progress.
  const s = subjectOf(c.subject.type);
  const doc = await s.model.findById(c.subject.id, 'workflow').lean<{ workflow: { state: string } }>();
  if (doc && availableActions(s.workflow, doc.workflow.state, actor.role).some((a) => a.action === 'start_review')) {
    await withTransaction(async (session) => {
      await transition({ def: s.workflow, model: s.model, entityType: s.type, id: c.subject.id, action: 'start_review', actor, session });
      if (s.afterDecision) await s.afterDecision(c.subject.id, 'start_review', actor, session);
    });
  }
  await recordAudit({ actor, action: 'verificationCase.assign', entity: { type: 'verificationCase', id: c._id } });
  return c;
}

/**
 * Applies a reviewer's decision to the subject. `expectedVersion` is the subject version the
 * reviewer saw: if anyone (another reviewer, the applicant) changed it since, this fails with
 * 409 STALE_STATE rather than deciding on outdated information.
 */
export async function decide(caseId: string, input: { action: string; reason?: string; expectedVersion?: number }, actor: Actor & { id: string }, session?: ClientSession) {
  const run = async (s0?: ClientSession) => {
    const c = await VerificationCase.findById(caseId).session(s0 ?? null);
    if (!c) throw ApiError.notFound('Case not found');
    if (c.assignee && String(c.assignee) !== actor.id && c.status === 'OPEN') {
      throw new ApiError(409, 'CASE_ASSIGNED', 'Another reviewer is handling this case. Take it over first.');
    }
    const s = subjectOf(c.subject.type);
    const res = await transition({
      def: s.workflow,
      model: s.model,
      entityType: s.type,
      id: c.subject.id,
      action: input.action,
      actor,
      reason: input.reason,
      expectedVersion: input.expectedVersion,
      guard: s.guard ? (doc) => s.guard!(doc as Record<string, unknown>, input.action) : undefined,
      session: s0,
    });
    await VerificationCase.updateOne(
      { _id: c._id },
      { $set: { lastDecision: { action: input.action, reason: input.reason, by: actor.id, at: new Date() } }, $inc: { version: 1 } },
      { session: s0 },
    );
    // A decision may move the subject back into review (reopen): make sure the case is open.
    if ((s.workflow.reviewStates ?? []).includes(res.to) && c.status === 'CLOSED') {
      await openCase(c.subject, c.owner, c.title, s0);
    } else {
      await syncCaseStatus(c, res.to, s0);
    }
    if (s.afterDecision) await s.afterDecision(c.subject.id, input.action, actor, s0);
    return res;
  };
  return session ? run(session) : withTransaction(run);
}

/** Decides on a subject directly (without knowing its case id) — used by compatibility endpoints. */
export async function decideSubject(
  subject: { type: string; id: Types.ObjectId },
  owner: Types.ObjectId | string,
  input: { action: string; reason?: string },
  actor: Actor & { id: string },
  session?: ClientSession,
) {
  const s = subjectOf(subject.type);
  let c = await VerificationCase.findOne({ 'subject.type': subject.type, 'subject.id': subject.id }).session(session ?? null);
  if (!c) c = await openCase(subject, owner, s.label, session);
  // Compatibility decisions act as the case's reviewer.
  return decide(String(c!._id), input, actor, session);
}

/** Keeps a case in step with its subject after a transition made outside `decide` (e.g. resubmission). */
export async function syncCase(subject: { type: string; id: Types.ObjectId }, owner: Types.ObjectId | string, title: string, state: string, session?: ClientSession) {
  const s = subjectOf(subject.type);
  if ((s.workflow.reviewStates ?? []).includes(state)) return openCase(subject, owner, title, session);
  const c = await VerificationCase.findOne({ 'subject.type': subject.type, 'subject.id': subject.id }).session(session ?? null);
  if (c) await syncCaseStatus(c, state, session);
  return c;
}
