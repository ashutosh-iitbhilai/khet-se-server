/**
 * Onboarding engine: multi-step applications driven by a form definition and a workflow.
 *
 * A *program* (e.g. "farmer") plugs in its form, its workflow and hooks for domain rules.
 * The engine owns drafts, per-step validation, resume, reference numbers and submission.
 * The authoritative state lives here on the server — never in the browser.
 */
import crypto from 'crypto';
import { Schema, model, type ClientSession, type Types } from 'mongoose';
import { jsonTransform } from '../../models/common';
import { ApiError } from '../../utils/ApiError';
import { withTransaction } from '../../utils/transaction';
import { findStep, validateStep, type Answers, type FormDefinition } from '../forms';
import { availableActions, transition, workflowField, type WorkflowDefinition, type WorkflowState } from '../workflow';
import type { Actor } from '../audit';

export interface StepRecord {
  values: Answers;
  completed: boolean;
  updatedAt: Date;
}

export interface IOnboardingApplication {
  _id: Types.ObjectId;
  program: string;
  formId: string;
  formVersion: number;
  user: Types.ObjectId;
  subject: { type: string; id: Types.ObjectId };
  reference: string;
  steps: Map<string, StepRecord>;
  workflow: WorkflowState;
  submittedAt?: Date;
  submissions: number;
  createdAt: Date;
  updatedAt: Date;
}

const stepSchema = new Schema<StepRecord>(
  { values: { type: Schema.Types.Mixed, default: {} }, completed: { type: Boolean, default: false }, updatedAt: { type: Date, default: () => new Date() } },
  { _id: false, minimize: false },
);

const applicationSchema = new Schema<IOnboardingApplication>(
  {
    program: { type: String, required: true },
    formId: { type: String, required: true },
    formVersion: { type: Number, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    subject: { type: { type: String, required: true }, id: { type: Schema.Types.ObjectId, required: true } },
    reference: { type: String, required: true, unique: true },
    steps: { type: Map, of: stepSchema, default: {} },
    // Workflow states vary per program, so the enum is checked by the engine, not the schema.
    workflow: { ...workflowField({ id: 'any', version: 1, states: [], initial: 'DRAFT', transitions: [] }), state: { type: String, required: true, default: 'DRAFT' } },
    submittedAt: Date,
    submissions: { type: Number, default: 0 },
  },
  { timestamps: true, toJSON: jsonTransform },
);
// One application per subject per program.
applicationSchema.index({ program: 1, 'subject.type': 1, 'subject.id': 1 }, { unique: true });
applicationSchema.index({ program: 1, 'workflow.state': 1, submittedAt: 1 });
applicationSchema.index({ user: 1 });

export const OnboardingApplication = model<IOnboardingApplication>('OnboardingApplication', applicationSchema, 'onboardingApplications');
export type ApplicationDoc = IOnboardingApplication;

export interface OnboardingProgram {
  id: string;
  referencePrefix: string;
  form: FormDefinition;
  workflow: WorkflowDefinition;
  /** States in which the applicant may still change answers. */
  editableStates: readonly string[];
  /** Domain completion check for a step (e.g. "a farm exists"). Returns field errors. */
  checkStep?: (app: ApplicationDoc, stepId: string) => Promise<{ field: string; message: string }[]>;
  /** Called after a step is saved (same transaction) — e.g. mirror answers onto the profile. */
  onStepSaved?: (app: ApplicationDoc, stepId: string, values: Answers, session?: ClientSession) => Promise<void>;
  /** Called after the submit transition (same transaction) — e.g. open review cases. */
  onSubmitted?: (app: ApplicationDoc, actor: Actor, session?: ClientSession) => Promise<void>;
  /** Called after any transition of the application (same transaction). */
  afterTransition?: (app: ApplicationDoc, session?: ClientSession) => Promise<void>;
}

const programs = new Map<string, OnboardingProgram>();
export function registerProgram(p: OnboardingProgram) {
  programs.set(p.id, p);
}
export function getProgram(id: string): OnboardingProgram {
  const p = programs.get(id);
  if (!p) throw new Error(`Unknown onboarding program ${id}`);
  return p;
}

function newReference(prefix: string) {
  const d = new Date();
  const ym = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}`;
  // Crockford-style alphabet: no 0/O/1/I confusion when read over the phone.
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const rand = Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
  return `${prefix}-${ym}-${rand}`;
}

/** Returns the subject's application, creating the draft on first use. Idempotent. */
export async function ensureApplication(programId: string, user: string | Types.ObjectId, subject: { type: string; id: Types.ObjectId }, session?: ClientSession) {
  const p = getProgram(programId);
  const existing = await OnboardingApplication.findOne({ program: p.id, 'subject.type': subject.type, 'subject.id': subject.id }).session(session ?? null);
  if (existing) return existing;
  try {
    const [created] = await OnboardingApplication.create(
      [{ program: p.id, formId: p.form.id, formVersion: p.form.version, user, subject, reference: newReference(p.referencePrefix), workflow: { state: p.workflow.initial, version: 0, updatedAt: new Date() } }],
      { session },
    );
    return created;
  } catch (err) {
    // Two first requests at once: the unique index lets one win; return it.
    if ((err as { code?: number }).code === 11000) {
      const again = await OnboardingApplication.findOne({ program: p.id, 'subject.type': subject.type, 'subject.id': subject.id }).session(session ?? null);
      if (again) return again;
    }
    throw err;
  }
}

/** A view of the application for its owner: answers, step completion, what to do next. */
export async function describe(app: ApplicationDoc, role: string) {
  const p = getProgram(app.program);
  const steps = await Promise.all(
    p.form.steps.map(async (s) => {
      const rec = app.steps.get(s.id);
      const domainErrors = p.checkStep ? await p.checkStep(app, s.id) : [];
      const fieldResult = validateStep(s, rec?.values ?? {}, 'complete');
      return {
        id: s.id,
        title: s.title,
        values: rec?.values ?? {},
        complete: fieldResult.ok && domainErrors.length === 0 && (s.fields.length === 0 || !!rec?.completed),
        missing: [...fieldResult.errors, ...domainErrors],
      };
    }),
  );
  return {
    id: String(app._id),
    reference: app.reference,
    program: app.program,
    formVersion: app.formVersion,
    state: app.workflow.state,
    version: app.workflow.version,
    reason: app.workflow.reason,
    editable: p.editableStates.includes(app.workflow.state),
    submittedAt: app.submittedAt,
    steps,
    readyToSubmit: steps.every((s) => s.complete),
    actions: availableActions(p.workflow, app.workflow.state, role),
  };
}

/** Saves one step. `draft` stores partial answers; otherwise the step must be complete. */
export async function saveStep(app: ApplicationDoc, stepId: string, input: Answers, mode: 'draft' | 'complete') {
  const p = getProgram(app.program);
  const step = findStep(p.form, stepId);
  if (!step) throw ApiError.notFound('Unknown step');
  if (!p.editableStates.includes(app.workflow.state)) {
    throw new ApiError(409, 'NOT_EDITABLE', 'This application is with our reviewers and cannot be changed right now');
  }
  // Merge with what was saved before so auto-save of one field never wipes another.
  const merged = { ...(app.steps.get(stepId)?.values ?? {}), ...input };
  const result = validateStep(step, merged, mode);
  if (!result.ok) throw ApiError.badRequest('Please check the highlighted fields', result.errors);
  if (mode === 'complete' && p.checkStep) {
    const domainErrors = await p.checkStep(app, stepId);
    if (domainErrors.length) throw ApiError.badRequest(domainErrors[0].message, domainErrors);
  }
  return withTransaction(async (session) => {
    const updated = await OnboardingApplication.findOneAndUpdate(
      { _id: app._id, 'workflow.version': app.workflow.version },
      { $set: { [`steps.${stepId}`]: { values: result.values, completed: mode === 'complete', updatedAt: new Date() } } },
      { new: true, session },
    );
    if (!updated) throw new ApiError(409, 'STALE_STATE', 'This application changed in the meantime. Reload and try again.');
    if (p.onStepSaved) await p.onStepSaved(updated, stepId, result.values, session);
    return updated;
  });
}

/** Submits (or resubmits) the application after validating every step. */
export async function submit(app: ApplicationDoc, actor: Actor, expectedVersion?: number) {
  const p = getProgram(app.program);
  const view = await describe(app, actor.role);
  const incomplete = view.steps.filter((s) => !s.complete);
  if (incomplete.length) {
    throw new ApiError(422, 'INCOMPLETE_APPLICATION', `Please complete: ${incomplete.map((s) => s.title).join(', ')}`, incomplete.map((s) => ({ step: s.id, missing: s.missing })));
  }
  return withTransaction(async (session) => {
    await transition({
      def: p.workflow,
      model: OnboardingApplication,
      entityType: 'onboardingApplication',
      id: app._id,
      action: 'submit',
      actor,
      expectedVersion,
      set: { submittedAt: new Date() },
      session,
    });
    const fresh = await OnboardingApplication.findByIdAndUpdate(app._id, { $inc: { submissions: 1 } }, { new: true, session });
    if (p.onSubmitted) await p.onSubmitted(fresh!, actor, session);
    if (p.afterTransition) await p.afterTransition(fresh!, session);
    return fresh!;
  });
}

/** Any other transition of an application (withdraw, review decisions, activation). */
export async function applyAction(
  appId: string | Types.ObjectId,
  action: string,
  actor: Actor,
  opts: { reason?: string; expectedVersion?: number; session?: ClientSession } = {},
) {
  const run = async (session?: ClientSession) => {
    const app = await OnboardingApplication.findById(appId).session(session ?? null);
    if (!app) throw ApiError.notFound('Application not found');
    const p = getProgram(app.program);
    const res = await transition({ def: p.workflow, model: OnboardingApplication, entityType: 'onboardingApplication', id: app._id, action, actor, reason: opts.reason, expectedVersion: opts.expectedVersion, session });
    const fresh = await OnboardingApplication.findById(app._id).session(session ?? null);
    if (p.afterTransition) await p.afterTransition(fresh!, session);
    return res;
  };
  return opts.session ? run(opts.session) : withTransaction(run);
}
