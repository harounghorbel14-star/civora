/** Public interface of the identity-access module. Other modules and tools may import ONLY from this file. */
export { cleanupUnactivated, cleanupUnactivatedAccounts } from './cleanup-unactivated';
export { IdentityAccessModule } from './identity-access.module';
export { AgentGuard, type AgentIdentity, type AgentRequest } from './agent.guard';
export { IdentityGuard, type Identity, type IdentifiedRequest } from './identity.guard';
export { RequireStepUp, StepUpGuard } from './step-up.guard';
export { MANDATE_AUTHORITY, PERSON_CONTACTS, POLICY_ENGINE, STAFF_DIRECTORY, STEP_UP_MAX_AGE } from './tokens';
export type { MandateAuthority } from './mandate-authority';
export type { PersonContacts } from './person-contacts';
export type { StaffDirectory, UnitRole } from './staff-directory';
export type { StaffContext } from './iam.repository';
