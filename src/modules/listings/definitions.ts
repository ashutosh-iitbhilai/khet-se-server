/**
 * Khet Se configuration for listings and harvest batches: the two state machines, the
 * quality policy, and which batch changes need a new quality check.
 */
import { defineWorkflow } from '../../core/workflow';
import { env } from '../../config/env';

const FARMER = ['farmer'] as const;
const SYSTEM = ['system'] as const;
const ADMIN = ['admin'] as const;

/**
 * The commercial offer. Customers see only PUBLISHED listings (mirrored to `isActive`, which
 * the geo indexes and the shared sellable rule use).
 */
export const listingWorkflow = defineWorkflow({
  id: 'listing',
  version: 1,
  states: ['DRAFT', 'SUBMITTED', 'VALIDATING', 'QUALITY_REVIEW', 'APPROVED', 'PUBLISHED', 'ACTION_REQUIRED', 'REJECTED', 'PAUSED', 'EXPIRED', 'ARCHIVED'],
  initial: 'DRAFT',
  transitions: [
    { action: 'submit', from: ['DRAFT', 'ACTION_REQUIRED', 'REJECTED', 'EXPIRED'], to: 'SUBMITTED', roles: FARMER, label: 'Submit for sale' },
    { action: 'validate', from: ['SUBMITTED'], to: 'VALIDATING', roles: SYSTEM },
    { action: 'validation_failed', from: ['VALIDATING'], to: 'ACTION_REQUIRED', roles: SYSTEM, requiresReason: true },
    { action: 'await_quality', from: ['VALIDATING'], to: 'QUALITY_REVIEW', roles: SYSTEM },
    // A batch passing its quality check approves the listing (also bringing an expired one back).
    { action: 'approve', from: ['VALIDATING', 'QUALITY_REVIEW', 'EXPIRED'], to: 'APPROVED', roles: [...SYSTEM, ...ADMIN] },
    { action: 'reject', from: ['QUALITY_REVIEW'], to: 'REJECTED', roles: [...SYSTEM, ...ADMIN], requiresReason: true },
    { action: 'request_info', from: ['QUALITY_REVIEW'], to: 'ACTION_REQUIRED', roles: [...SYSTEM, ...ADMIN], requiresReason: true },
    { action: 'publish', from: ['APPROVED', 'PAUSED'], to: 'PUBLISHED', roles: [...FARMER, ...SYSTEM], label: 'Put on sale' },
    { action: 'pause', from: ['PUBLISHED', 'APPROVED'], to: 'PAUSED', roles: [...FARMER, ...SYSTEM], label: 'Pause' },
    // The batch on sale needs a new check and no other approved batch can take its place.
    { action: 'requalify', from: ['PUBLISHED', 'APPROVED', 'PAUSED'], to: 'QUALITY_REVIEW', roles: SYSTEM },
    { action: 'expire', from: ['PUBLISHED', 'APPROVED', 'PAUSED', 'QUALITY_REVIEW'], to: 'EXPIRED', roles: SYSTEM },
    { action: 'archive', from: ['DRAFT', 'SUBMITTED', 'QUALITY_REVIEW', 'APPROVED', 'PUBLISHED', 'ACTION_REQUIRED', 'REJECTED', 'PAUSED', 'EXPIRED'], to: 'ARCHIVED', roles: FARMER, label: 'Archive' },
    { action: 'restore', from: ['ARCHIVED'], to: 'DRAFT', roles: FARMER, label: 'Restore as draft' },
  ],
});
export type ListingState = (typeof listingWorkflow.states)[number];

/** A physical harvest (or processing run). Each batch has its own quality history. */
export const batchQualityWorkflow = defineWorkflow({
  id: 'batch-quality',
  version: 1,
  states: ['NOT_INSPECTED', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'REINSPECTION_REQUIRED', 'EXPIRED'],
  initial: 'NOT_INSPECTED',
  reviewStates: ['SUBMITTED', 'UNDER_REVIEW'],
  transitions: [
    { action: 'submit', from: ['NOT_INSPECTED', 'SUBMITTED', 'UNDER_REVIEW', 'REJECTED', 'REINSPECTION_REQUIRED'], to: 'SUBMITTED', roles: [...FARMER, ...SYSTEM], label: 'Submit for quality check' },
    { action: 'start_review', from: ['SUBMITTED'], to: 'UNDER_REVIEW', roles: ADMIN, label: 'Start review' },
    { action: 'approve', from: ['SUBMITTED', 'UNDER_REVIEW'], to: 'APPROVED', roles: [...ADMIN, ...SYSTEM], label: 'Approve quality' },
    { action: 'reject', from: ['SUBMITTED', 'UNDER_REVIEW'], to: 'REJECTED', roles: ADMIN, requiresReason: true, label: 'Reject' },
    { action: 'require_reinspection', from: ['APPROVED'], to: 'REINSPECTION_REQUIRED', roles: [...ADMIN, ...SYSTEM], requiresReason: true, label: 'Require re-inspection' },
    { action: 'expire', from: ['NOT_INSPECTED', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REINSPECTION_REQUIRED'], to: 'EXPIRED', roles: SYSTEM },
  ],
});
export type BatchState = (typeof batchQualityWorkflow.states)[number];

/**
 * How a batch's quality is decided.
 *   self   — the farmer's declaration, accepted when the automated checks pass (dates, shelf
 *            life, organic claim backed by a verified certificate);
 *   review — an admin approves it from the verification queue.
 * Phase 3 adds geo-tagged inspections with checklists as a third mode.
 */
export type QualityMode = 'self' | 'review';
export function qualityModeFor(category: string): QualityMode {
  const list = env.QUALITY_REVIEW_CATEGORIES;
  return list.includes('all') || list.includes(category) ? 'review' : 'self';
}

/**
 * Changing these on an APPROVED batch needs a new quality check ("configurable revalidation").
 * Raising the quantity by more than `quantityIncreasePct` also does: a much larger lot is a
 * different lot.
 */
export const REVALIDATION = {
  criticalFields: ['harvestDate', 'processedDate', 'expiryDate', 'organicClaim'] as const,
  quantityIncreasePct: 50,
};
