import { z } from 'zod';
import { MICROSOFT_GRAPH_RESOURCE_APPLICATION_ID } from './profiles';

const guidSchema = z.string().guid();
const timestampSchema = z.string().datetime({ offset: true });

export const retestRequestSchema = z.object({
  correlationId: guidSchema,
  tenantId: guidSchema,
}).strict();

/**
 * Identity-first consent, phase 1: redeem a v2 OIDC code and verify the
 * administrator's id_token. `expectedTenantId: null` means the sign-in ran at
 * the `organizations` authority (initial connect); a GUID pins redemption and
 * the `tid` equality check to that tenant (reconnect of a bound row, upgrade).
 */
export const verifyConsentIdentityRequestSchema = z.object({
  correlationId: guidSchema,
  consentAttemptId: guidSchema,
  expectedTenantId: guidSchema.nullable(),
  authorizationCode: z.string().min(1).max(8192),
  codeVerifier: z.string().min(43).max(128),
  nonce: z.string().min(1).max(512),
  redirectUri: z.string().url().max(2048),
}).strict();

export const identityFailureCodeSchema = z.enum([
  'admin_role_required',
  'tenant_mismatch',
  'credential_unavailable',
  'identity_token_invalid',
]);

/**
 * Why an identity proof ended as `identity_token_invalid` (#15047). A fixed
 * word only: never anything from the token or from Microsoft's answer. Not in
 * the answer of an executor from before it.
 */
export const IDENTITY_FAILURE_REASONS = [
  'callback_mismatch',
  'request_invalid',
  /** Microsoft refused the authorization code. */
  'code_redemption_rejected',
  /** Microsoft's token endpoint did not answer in time or usably. */
  'code_redemption_failed',
  'signing_keys_unavailable',
  'signature_invalid',
  'token_expired',
  'audience_mismatch',
  'issuer_mismatch',
  'nonce_mismatch',
  /** No `wids` claim: the app registration does not send the directory roles. */
  'roles_claim_missing',
  'claim_missing',
  'token_malformed',
] as const;
export type IdentityFailureReason = (typeof IDENTITY_FAILURE_REASONS)[number];

/** Identity proof only: no application-token, probe, grant, or token fields. */
export const verifyConsentIdentityResultSchema = z.union([
  z.object({
    success: z.literal(true),
    tenantId: guidSchema,
    administratorObjectId: guidSchema,
    administratorUsername: z.string().min(1).max(256).nullable(),
    verifiedAt: timestampSchema,
  }).strict(),
  z.object({
    success: z.literal(false),
    errorCode: identityFailureCodeSchema,
    reason: z.enum(IDENTITY_FAILURE_REASONS).optional(),
  }).strict(),
]);

export const executorFailureCodeSchema = z.enum([
  'admin_role_required',
  'tenant_mismatch',
  'credential_unavailable',
  'identity_token_invalid',
  'application_token_invalid',
  'organization_probe_failed',
]);

export const canonicalAppRoleAssignmentSchema = z.object({
  resourceApplicationId: guidSchema,
  appRoleId: guidSchema,
  value: z.string().min(1).nullable(),
}).strict();

const verifiedResultFields = {
  success: z.literal(true),
  tenantId: guidSchema,
  applicationId: guidSchema,
  organizationDisplayName: z.string().min(1).max(256),
  manifestVersion: z.number().int().positive(),
  verifiedAt: timestampSchema,
} as const;

/**
 * A grant observed through the Graph token fallback (#12085): a Microsoft
 * Graph role whose id is the manifest's (required roles) or unresolved (any
 * other role, `appRoleId: null`). The value is always present.
 */
export const graphTokenRoleAssignmentSchema = z.object({
  resourceApplicationId: z.literal(MICROSOFT_GRAPH_RESOURCE_APPLICATION_ID),
  appRoleId: guidSchema.nullable(),
  value: z.string().min(1),
}).strict();

const exactReconciliationFields = {
  grantReconciliation: z.literal('complete'),
  // Optional only for deploy skew: an executor built before #12085 omits it,
  // and such an executor only ever read the exact inventory. Every current
  // executor sends it. graph_token_only (below) always requires it.
  grantReconciliationMode: z.literal('exact').optional(),
  observedGrants: z.array(canonicalAppRoleAssignmentSchema),
  missingGrants: z.array(canonicalAppRoleAssignmentSchema),
  unexpectedGrants: z.array(canonicalAppRoleAssignmentSchema),
  grantsVerifiedAt: timestampSchema,
} as const;

/**
 * Complete for Microsoft Graph only: the appRoleAssignments read was denied,
 * so app roles on other resources were not checked. Missing grants always
 * come from the manifest and keep their ids.
 */
const graphTokenOnlyReconciliationFields = {
  grantReconciliation: z.literal('complete'),
  grantReconciliationMode: z.literal('graph_token_only'),
  observedGrants: z.array(graphTokenRoleAssignmentSchema),
  missingGrants: z.array(canonicalAppRoleAssignmentSchema),
  unexpectedGrants: z.array(graphTokenRoleAssignmentSchema),
  grantsVerifiedAt: timestampSchema,
} as const;

const unavailableReconciliationFields = {
  grantReconciliation: z.literal('unavailable'),
  errorCode: z.literal('grant_reconciliation_unavailable'),
  observedGrants: z.null(),
  missingGrants: z.null(),
  unexpectedGrants: z.null(),
  grantsVerifiedAt: z.null(),
} as const;

const executorFailureResultSchema = z.object({
  success: z.literal(false),
  errorCode: executorFailureCodeSchema,
}).strict();

const retestVerifiedResultSchema = z.union([
  z.object({
    ...verifiedResultFields,
    ...exactReconciliationFields,
  }).strict(),
  z.object({
    ...verifiedResultFields,
    ...graphTokenOnlyReconciliationFields,
  }).strict(),
  z.object({
    ...verifiedResultFields,
    ...unavailableReconciliationFields,
  }).strict(),
]);

export const retestResultSchema = z.union([
  retestVerifiedResultSchema,
  executorFailureResultSchema,
]);

export type RetestRequest = z.infer<typeof retestRequestSchema>;
export type VerifyConsentIdentityRequest = z.infer<typeof verifyConsentIdentityRequestSchema>;
export type VerifyConsentIdentityResult = z.infer<typeof verifyConsentIdentityResultSchema>;
export type IdentityFailureCode = z.infer<typeof identityFailureCodeSchema>;
export type ExecutorFailureCode = z.infer<typeof executorFailureCodeSchema>;
export type RetestResult = z.infer<typeof retestResultSchema>;
