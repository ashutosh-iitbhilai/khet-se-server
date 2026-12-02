/** Public interface of the farmer onboarding & verification module. Other modules import only this file. */
export {
  PROGRAM,
  ensureApplicationForFarmer,
  myApplication,
  saveStep,
  submitApplication,
  withdrawApplication,
  saveCertificate,
  legacyCertificate,
  legacyDecision,
  reviewDetails,
  duplicateWarnings,
  type ProfileDecision,
  type ReviewDecision,
  type AppliedDecision,
  onFarmCreated,
  onFarmMoved,
  resubmitFarm,
  syncFarmer,
  tryActivate,
  expireCertificates,
} from './service';
export { Certificate } from './certificate.model';
export * from './definitions';
export { MARKETPLACE_FARMER, MARKETPLACE_FARM } from './visibility';
export { default as onboardingRoutes, verificationRoutes, documentRoutes, certificateRoutes } from './routes';
