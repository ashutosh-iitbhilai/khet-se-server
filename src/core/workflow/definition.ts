/**
 * Workflow definitions: plain data describing a state machine. Reusable by any marketplace —
 * the engine knows nothing about farmers or farms; domains supply definitions and guards.
 */

/** Who performs a transition. `system` is used by jobs and automatic activation. */
export type WorkflowRole = string;

export interface TransitionDef<S extends string, A extends string> {
  action: A;
  from: readonly S[];
  to: S;
  /** Roles allowed to perform it. */
  roles: readonly WorkflowRole[];
  /** A reason must be given (rejections, suspensions, requests for information). */
  requiresReason?: boolean;
  /** Human label for UIs. */
  label?: string;
}

export interface WorkflowDefinition<S extends string = string, A extends string = string> {
  id: string;
  version: number;
  states: readonly S[];
  initial: S;
  /** States in which the subject waits for a reviewer (used to build review queues). */
  reviewStates?: readonly S[];
  transitions: readonly TransitionDef<S, A>[];
}

export function defineWorkflow<const S extends string, const A extends string>(def: WorkflowDefinition<S, A>): WorkflowDefinition<S, A> {
  // Fail fast on typos: every transition must reference declared states.
  for (const t of def.transitions) {
    for (const s of [...t.from, t.to]) {
      if (!def.states.includes(s)) throw new Error(`Workflow ${def.id}: unknown state "${s}" in action "${t.action}"`);
    }
  }
  if (!def.states.includes(def.initial)) throw new Error(`Workflow ${def.id}: unknown initial state`);
  return def;
}

/** The transition for `action` from `state`, or undefined. */
export function findTransition<S extends string, A extends string>(def: WorkflowDefinition<S, A>, state: S, action: A) {
  return def.transitions.find((t) => t.action === action && t.from.includes(state));
}

/** Actions a role may take from a state — drives buttons in the UI. */
export function availableActions<S extends string, A extends string>(def: WorkflowDefinition<S, A>, state: S, role: WorkflowRole) {
  return def.transitions
    .filter((t) => t.from.includes(state) && t.roles.includes(role))
    .map((t) => ({ action: t.action, to: t.to, requiresReason: !!t.requiresReason, label: t.label ?? t.action }));
}

/** The shape every workflow-managed document stores. */
export interface WorkflowState<S extends string = string> {
  state: S;
  /** Increments on every transition — the optimistic-concurrency token. */
  version: number;
  updatedAt: Date;
  /** Reason given for the last transition (shown to the subject, e.g. why it was rejected). */
  reason?: string;
}
