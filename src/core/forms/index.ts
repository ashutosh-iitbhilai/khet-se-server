/**
 * Dynamic form engine: versioned, data-only form definitions turned into Zod validators.
 * The same definition is served to the web client to render the form, so the rules live once.
 *
 * Supports text / textarea / number / date / boolean / select / multiselect / document fields,
 * required fields, min/max, patterns, and conditional fields (`showIf`). Hidden fields are
 * dropped before saving, so stale answers to questions that no longer apply are never stored.
 */
import { z, type ZodTypeAny } from 'zod';

export type FieldType = 'text' | 'textarea' | 'number' | 'date' | 'boolean' | 'select' | 'multiselect' | 'document';

export interface FieldCondition {
  field: string;
  equals: string | number | boolean;
}

export interface FieldDef {
  name: string;
  type: FieldType;
  label: string;
  hint?: string;
  required?: boolean;
  /** text: length; number: value; multiselect: item count. */
  min?: number;
  max?: number;
  pattern?: string;
  patternMessage?: string;
  options?: { value: string; label: string }[];
  /** date: must be after today / not after today. */
  future?: boolean;
  past?: boolean;
  showIf?: FieldCondition;
}

export interface StepDef {
  id: string;
  title: string;
  description?: string;
  /** Steps with no fields are completed by domain logic (e.g. "add a farm"). */
  fields: FieldDef[];
}

export interface FormDefinition {
  id: string;
  version: number;
  steps: StepDef[];
}

export type Answers = Record<string, unknown>;

export const isVisible = (f: FieldDef, answers: Answers) => !f.showIf || answers[f.showIf.field] === f.showIf.equals;

function fieldSchema(f: FieldDef): ZodTypeAny {
  switch (f.type) {
    case 'text':
    case 'textarea': {
      let s = z.string().trim();
      if (f.min) s = s.min(f.min, `At least ${f.min} characters`);
      s = s.max(f.max ?? (f.type === 'text' ? 200 : 2000), `At most ${f.max ?? (f.type === 'text' ? 200 : 2000)} characters`);
      if (f.pattern) s = s.regex(new RegExp(f.pattern), f.patternMessage ?? 'Invalid format');
      return s;
    }
    case 'number': {
      let s = z.coerce.number({ invalid_type_error: 'Enter a number' });
      if (f.min !== undefined) s = s.min(f.min, `At least ${f.min}`);
      if (f.max !== undefined) s = s.max(f.max, `At most ${f.max}`);
      return s;
    }
    case 'date':
      return z.coerce.date({ invalid_type_error: 'Enter a valid date' }).superRefine((d, ctx) => {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (f.future && d <= today) ctx.addIssue({ code: 'custom', message: 'Must be a future date' });
        if (f.past && d > new Date()) ctx.addIssue({ code: 'custom', message: 'Cannot be in the future' });
      });
    case 'boolean':
      return z.boolean();
    case 'select': {
      const values = (f.options ?? []).map((o) => o.value);
      return z.string().refine((v) => values.includes(v), 'Choose one of the options');
    }
    case 'multiselect': {
      const values = (f.options ?? []).map((o) => o.value);
      let s = z.array(z.string().refine((v) => values.includes(v), 'Unknown option'));
      if (f.min) s = s.min(f.min, `Choose at least ${f.min}`);
      if (f.max) s = s.max(f.max, `Choose at most ${f.max}`);
      return s;
    }
    case 'document':
      // A document id from the evidence store, or an https link when uploads are not configured.
      return z.string().trim().refine((v) => /^[a-f0-9]{24}$/.test(v) || /^https:\/\/\S+$/.test(v), 'Upload a file or give an https link');
  }
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

export interface StepValidation {
  ok: boolean;
  /** Visible, cleaned values (hidden and unknown fields removed). */
  values: Answers;
  errors: { field: string; message: string }[];
}

/**
 * Validates one step. `mode: 'draft'` checks only the values that are present (so a half-filled
 * step can be saved); `mode: 'complete'` also enforces required fields.
 */
export function validateStep(step: StepDef, input: Answers, mode: 'draft' | 'complete'): StepValidation {
  const values: Answers = {};
  const errors: StepValidation['errors'] = [];
  for (const f of step.fields) {
    if (!isVisible(f, input)) continue;
    const raw = input[f.name];
    if (isEmpty(raw)) {
      if (mode === 'complete' && f.required) errors.push({ field: f.name, message: `${f.label} is required` });
      continue;
    }
    const r = fieldSchema(f).safeParse(raw);
    if (r.success) values[f.name] = r.data;
    else errors.push({ field: f.name, message: r.error.issues[0]?.message ?? 'Invalid value' });
  }
  return { ok: errors.length === 0, values, errors };
}

export function findStep(form: FormDefinition, stepId: string) {
  return form.steps.find((s) => s.id === stepId);
}
