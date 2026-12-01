/**
 * Who customers can see. One definition used by discovery, product pages, farmer profiles and
 * checkout, so they can never disagree. (The algorithm checker applies the same rule independently.)
 */
export const MARKETPLACE_FARMER = { onboardingState: 'ACTIVE' } as const;
export const MARKETPLACE_FARM = { isActive: true, 'workflow.state': 'ACTIVE' } as const;
