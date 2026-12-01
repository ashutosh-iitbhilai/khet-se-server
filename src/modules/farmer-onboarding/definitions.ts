/**
 * Khet Se configuration of the reusable engines: the farmer onboarding form and the three
 * independent state machines (farmer onboarding, farm verification, certificate verification).
 * Another marketplace changes this file, not the engines.
 */
import { defineWorkflow } from '../../core/workflow';
import type { FormDefinition } from '../../core/forms';
import { FARMING_PRACTICES } from '../../models/Farmer';

const ADMIN = ['admin'] as const;
const FARMER = ['farmer'] as const;
const SYSTEM = ['system'] as const;

export const farmerOnboardingWorkflow = defineWorkflow({
  id: 'farmer-onboarding',
  version: 1,
  states: ['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED', 'APPROVED', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'WITHDRAWN'],
  initial: 'DRAFT',
  reviewStates: ['SUBMITTED', 'UNDER_REVIEW'],
  transitions: [
    { action: 'submit', from: ['DRAFT', 'ACTION_REQUIRED', 'REJECTED', 'WITHDRAWN'], to: 'SUBMITTED', roles: FARMER, label: 'Submit application' },
    { action: 'withdraw', from: ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'WITHDRAWN', roles: FARMER, label: 'Withdraw' },
    { action: 'start_review', from: ['SUBMITTED'], to: 'UNDER_REVIEW', roles: ADMIN, label: 'Start review' },
    { action: 'approve', from: ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'APPROVED', roles: ADMIN, label: 'Approve' },
    { action: 'request_info', from: ['SUBMITTED', 'UNDER_REVIEW'], to: 'ACTION_REQUIRED', roles: ADMIN, requiresReason: true, label: 'Ask for more information' },
    { action: 'reject', from: ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'REJECTED', roles: ADMIN, requiresReason: true, label: 'Reject' },
    { action: 'activate', from: ['APPROVED'], to: 'ACTIVE', roles: SYSTEM, label: 'Activate' },
    { action: 'suspend', from: ['APPROVED', 'ACTIVE'], to: 'SUSPENDED', roles: ADMIN, requiresReason: true, label: 'Suspend' },
    { action: 'reinstate', from: ['SUSPENDED'], to: 'APPROVED', roles: ADMIN, requiresReason: true, label: 'Reinstate' },
    { action: 'reopen', from: ['REJECTED', 'WITHDRAWN'], to: 'UNDER_REVIEW', roles: ADMIN, requiresReason: true, label: 'Reopen case' },
  ],
});
export type OnboardingState = (typeof farmerOnboardingWorkflow.states)[number];
export type OnboardingAction = (typeof farmerOnboardingWorkflow.transitions)[number]['action'];

export const farmVerificationWorkflow = defineWorkflow({
  id: 'farm-verification',
  version: 1,
  states: ['PENDING', 'UNDER_REVIEW', 'ACTION_REQUIRED', 'VERIFIED', 'ACTIVE', 'REJECTED', 'SUSPENDED'],
  initial: 'PENDING',
  reviewStates: ['PENDING', 'UNDER_REVIEW'],
  transitions: [
    { action: 'resubmit', from: ['ACTION_REQUIRED', 'REJECTED'], to: 'PENDING', roles: FARMER, label: 'Send for review again' },
    { action: 'start_review', from: ['PENDING'], to: 'UNDER_REVIEW', roles: ADMIN, label: 'Start review' },
    { action: 'approve', from: ['PENDING', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'VERIFIED', roles: ADMIN, label: 'Verify farm' },
    { action: 'request_info', from: ['PENDING', 'UNDER_REVIEW'], to: 'ACTION_REQUIRED', roles: ADMIN, requiresReason: true, label: 'Ask for more information' },
    { action: 'reject', from: ['PENDING', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'REJECTED', roles: ADMIN, requiresReason: true, label: 'Reject' },
    { action: 'activate', from: ['VERIFIED'], to: 'ACTIVE', roles: SYSTEM, label: 'Activate' },
    { action: 'suspend', from: ['VERIFIED', 'ACTIVE'], to: 'SUSPENDED', roles: ADMIN, requiresReason: true, label: 'Suspend' },
    { action: 'reinstate', from: ['SUSPENDED'], to: 'VERIFIED', roles: ADMIN, requiresReason: true, label: 'Reinstate' },
    { action: 'reopen', from: ['REJECTED'], to: 'UNDER_REVIEW', roles: ADMIN, requiresReason: true, label: 'Reopen case' },
    // A verified farm that moves must be checked again.
    { action: 'relocate', from: ['VERIFIED', 'ACTIVE'], to: 'PENDING', roles: SYSTEM, label: 'Location changed' },
  ],
});
export type FarmState = (typeof farmVerificationWorkflow.states)[number];

export const certificateWorkflow = defineWorkflow({
  id: 'certificate-verification',
  version: 1,
  states: ['NOT_SUBMITTED', 'SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED', 'VERIFIED', 'REJECTED', 'EXPIRED', 'REVOKED'],
  initial: 'NOT_SUBMITTED',
  reviewStates: ['SUBMITTED', 'UNDER_REVIEW'],
  transitions: [
    // Any change to a certificate's details (even a verified one) sends it back for review.
    { action: 'submit', from: ['NOT_SUBMITTED', 'SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED', 'VERIFIED', 'REJECTED', 'EXPIRED', 'REVOKED'], to: 'SUBMITTED', roles: FARMER, label: 'Submit certificate' },
    { action: 'withdraw', from: ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED', 'VERIFIED', 'REJECTED', 'EXPIRED', 'REVOKED'], to: 'NOT_SUBMITTED', roles: FARMER, label: 'Remove certificate' },
    { action: 'start_review', from: ['SUBMITTED'], to: 'UNDER_REVIEW', roles: ADMIN, label: 'Start review' },
    { action: 'approve', from: ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'VERIFIED', roles: ADMIN, label: 'Verify certificate' },
    { action: 'request_info', from: ['SUBMITTED', 'UNDER_REVIEW'], to: 'ACTION_REQUIRED', roles: ADMIN, requiresReason: true, label: 'Ask for more information' },
    { action: 'reject', from: ['SUBMITTED', 'UNDER_REVIEW', 'ACTION_REQUIRED'], to: 'REJECTED', roles: ADMIN, requiresReason: true, label: 'Reject' },
    { action: 'expire', from: ['VERIFIED'], to: 'EXPIRED', roles: SYSTEM, label: 'Expired' },
    { action: 'revoke', from: ['VERIFIED'], to: 'REVOKED', roles: ADMIN, requiresReason: true, label: 'Revoke' },
    { action: 'reopen', from: ['REJECTED', 'REVOKED'], to: 'UNDER_REVIEW', roles: ADMIN, requiresReason: true, label: 'Reopen case' },
  ],
});
export type CertificateState = (typeof certificateWorkflow.states)[number];

const PRACTICE_LABELS: Record<string, string> = {
  'natural-farming': 'Natural farming',
  'no-chemical-pesticides': 'No chemical pesticides',
  'drip-irrigation': 'Drip irrigation',
  vermicompost: 'Vermicompost',
  'crop-rotation': 'Crop rotation',
};

export const ISSUERS = [
  { value: 'PGS-India', label: 'PGS-India (Participatory Guarantee System)' },
  { value: 'NPOP', label: 'NPOP accredited certification body' },
  { value: 'other', label: 'Other' },
];

/**
 * Steps after account creation. Step "farm" has no fields: it is complete when the farmer has
 * registered at least one farm (farms are their own entities with their own verification).
 */
export const farmerOnboardingForm: FormDefinition = {
  id: 'farmer-onboarding',
  version: 1,
  steps: [
    {
      id: 'personal',
      title: 'About you',
      description: 'Your details and identity proof. Only Khet Se reviewers see your ID.',
      fields: [
        { name: 'bio', type: 'textarea', label: 'About you and your farming', required: true, min: 20, max: 1000, hint: 'Customers see this on your profile' },
        { name: 'experienceYears', type: 'number', label: 'Years of farming', required: true, min: 0, max: 80 },
        { name: 'languages', type: 'multiselect', label: 'Languages you speak', options: ['Hindi', 'Chhattisgarhi', 'English', 'Odia', 'Marathi'].map((l) => ({ value: l, label: l })) },
        {
          name: 'practices',
          type: 'multiselect',
          label: 'Farming practices',
          options: FARMING_PRACTICES.filter((p) => p !== 'certified-organic').map((p) => ({ value: p, label: PRACTICE_LABELS[p] ?? p })),
        },
        { name: 'addressLine', type: 'text', label: 'Home address', required: true, min: 5, max: 200 },
        { name: 'district', type: 'text', label: 'District', required: true, min: 2, max: 100 },
        { name: 'pincode', type: 'text', label: 'PIN code', required: true, pattern: '^\\d{6}$', patternMessage: 'Enter a 6-digit PIN code' },
        {
          name: 'idType',
          type: 'select',
          label: 'Identity proof',
          required: true,
          options: [
            { value: 'aadhaar', label: 'Aadhaar card' },
            { value: 'voter-id', label: 'Voter ID' },
            { value: 'kisan-card', label: 'Kisan credit card' },
            { value: 'land-record', label: 'Land record (B1 / P-II)' },
          ],
        },
        // Only the last 4 characters are kept: enough to match a document, useless if leaked.
        { name: 'idLast4', type: 'text', label: 'Last 4 characters of the ID number', required: true, pattern: '^[A-Za-z0-9]{4}$', patternMessage: 'Enter exactly the last 4 characters' },
        { name: 'idDocument', type: 'document', label: 'Photo or scan of the ID', required: true, hint: 'Cover all but the last 4 digits of an Aadhaar number' },
      ],
    },
    {
      id: 'farm',
      title: 'Your farm',
      description: 'Where you grow, how far you deliver, and photos of the farm.',
      fields: [],
    },
    {
      id: 'certification',
      title: 'Organic certification',
      description: 'Produce is shown as certified organic only after we verify a certificate.',
      fields: [
        { name: 'claimsOrganic', type: 'boolean', label: 'I have an organic certificate', required: true },
        { name: 'certificateNumber', type: 'text', label: 'Certificate number', required: true, min: 3, max: 80, showIf: { field: 'claimsOrganic', equals: true } },
        { name: 'issuer', type: 'select', label: 'Issuing authority', required: true, options: ISSUERS, showIf: { field: 'claimsOrganic', equals: true } },
        { name: 'issuedOn', type: 'date', label: 'Issue date', required: true, past: true, showIf: { field: 'claimsOrganic', equals: true } },
        { name: 'validUntil', type: 'date', label: 'Valid until', required: true, future: true, showIf: { field: 'claimsOrganic', equals: true } },
        { name: 'document', type: 'document', label: 'Certificate (photo or PDF)', required: true, showIf: { field: 'claimsOrganic', equals: true } },
      ],
    },
  ],
};
