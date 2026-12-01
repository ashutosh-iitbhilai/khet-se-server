/**
 * Marketplace visibility, in one place: only ACTIVE (verified) farmers and ACTIVE (verified,
 * open) farms are shown or sold. Defined by the farmer-onboarding module.
 */
import { MARKETPLACE_FARM, MARKETPLACE_FARMER } from '../modules/farmer-onboarding/visibility';

export { MARKETPLACE_FARM, MARKETPLACE_FARMER };

export const farmerVisible = (f: { onboardingState?: string } | null | undefined) => f?.onboardingState === MARKETPLACE_FARMER.onboardingState;
export const farmVisible = (f: { isActive?: boolean; workflow?: { state?: string } } | null | undefined) =>
  !!f?.isActive && f.workflow?.state === MARKETPLACE_FARM['workflow.state'];
