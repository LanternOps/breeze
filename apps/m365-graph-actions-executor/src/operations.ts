import {
  retestResultSchema,
  verifyConsentIdentityResultSchema,
  writeActionResultSchema,
  type ExecutorFailureCode,
  type IdentityFailureCode,
  type IdentityFailureReason,
  type RetestRequest,
  type RetestResult,
  type VerifyConsentIdentityRequest,
  type VerifyConsentIdentityResult,
  type WriteActionRequest,
  type WriteActionResult,
} from '@breeze/shared/m365';
import type { PinnedCertificateProvider } from './credentials/types';
import { ORGANIZATIONS_AUTHORITY } from './microsoft/clientAssertion';
import { GraphClientError, type MicrosoftGraphClient } from './microsoft/graphClient';
import {
  MicrosoftIdentityFailure,
  verifyMicrosoftAdminIdentity,
  type VerifiedMicrosoftAdminIdentity,
} from './microsoft/identity';
import { reconcileCustomerGraphActions } from './microsoft/reconcile';
import {
  createMicrosoftTokenClient,
  MicrosoftTokenClientError,
  type MicrosoftTokenClient,
  type OpaqueIdentityToken,
} from './microsoft/tokenClient';
import { executeGraphWriteAction } from './microsoft/writeActions';

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type TokenClientFactory = (credential: {
  certificatePem: string;
  privateKeyPem: string;
}) => MicrosoftTokenClient;

export interface ExecutorOperationDependencies {
  clientId: string;
  callbackUrl: string;
  certificateProvider: PinnedCertificateProvider;
  createTokenClient: TokenClientFactory;
  verifyIdentity: typeof verifyMicrosoftAdminIdentity;
  graphClient: MicrosoftGraphClient;
}

function failed(errorCode: ExecutorFailureCode) {
  return { success: false as const, errorCode };
}

function tokenFailure(stage: 'identity' | 'application'): ExecutorFailureCode {
  return stage === 'identity' ? 'identity_token_invalid' : 'application_token_invalid';
}

function mappedFailure(error: unknown, stage: 'credential' | 'identity' | 'application' | 'probe'):
ExecutorFailureCode {
  if (error instanceof MicrosoftIdentityFailure) return error.code;
  if (error instanceof GraphClientError) {
    return error.code === 'application_token_invalid'
      ? 'application_token_invalid'
      : 'organization_probe_failed';
  }
  if (error instanceof MicrosoftTokenClientError) {
    return tokenFailure(stage === 'identity' ? 'identity' : 'application');
  }
  if (stage === 'credential') return 'credential_unavailable';
  if (stage === 'identity') return 'identity_token_invalid';
  if (stage === 'application') return 'application_token_invalid';
  return 'organization_probe_failed';
}

const GRANT_RECONCILIATION_LOG_MESSAGE = '[m365-graph-actions-executor] grant reconciliation unavailable';
const GRAPH_TOKEN_FALLBACK_LOG_MESSAGE =
  '[m365-graph-actions-executor] grant reconciliation used the Graph token roles claim';
const MANIFEST_ROLE_IDS_LOG_MESSAGE =
  '[m365-graph-actions-executor] grant reconciliation resolved Graph role ids from the manifest and the token roles claim';

/**
 * The retest result carries only `grant_reconciliation_unavailable`; this line
 * names the Graph step and typed code behind it (#12085) so an operator can
 * tell a denied grant read from a timeout or an oversized response. Never logs
 * a token, provider body, or tenant identifier.
 */
function logGrantReconciliationSource(
  observation: Awaited<ReturnType<MicrosoftGraphClient['probeTenant']>>,
  correlationId: string,
): void {
  if (observation.observedGrants !== null) {
    // Not a failure: the resource lookup was denied (no Application.Read.All)
    // and the role names came from the manifest's fixed Graph role ids,
    // matched exactly against the token (#12085).
    if (observation.resourceRolesFromManifest) {
      console.info(MANIFEST_ROLE_IDS_LOG_MESSAGE, { operation: 'retest', correlationId });
    }
    return;
  }
  if (observation.graphTokenRoles !== undefined) {
    // Not a failure: the inventory read was denied (no Application.Read.All)
    // and the token roles claim was used instead (#12085). Logged so an
    // operator can see why the connection reports graph_token_only.
    console.info(GRAPH_TOKEN_FALLBACK_LOG_MESSAGE, { operation: 'retest', correlationId });
    return;
  }
  console.warn(GRANT_RECONCILIATION_LOG_MESSAGE, {
    operation: 'retest',
    correlationId,
    stage: observation.grantReconciliationFailure?.stage ?? null,
    code: observation.grantReconciliationFailure?.code ?? null,
  });
}

function verifiedResult(observation: Awaited<ReturnType<MicrosoftGraphClient['probeTenant']>>) {
  const reconciled = reconcileCustomerGraphActions(observation);
  const common = {
    success: true as const,
    tenantId: reconciled.tenantId,
    applicationId: reconciled.applicationId,
    organizationDisplayName: reconciled.organizationDisplayName,
    manifestVersion: reconciled.manifestVersion,
    verifiedAt: reconciled.verifiedAt,
  };
  if (reconciled.grantReconciliation === 'unavailable') {
    return {
      ...common,
      grantReconciliation: 'unavailable' as const,
      errorCode: 'grant_reconciliation_unavailable' as const,
      observedGrants: null,
      missingGrants: null,
      unexpectedGrants: null,
      grantsVerifiedAt: null,
    };
  }
  return {
    ...common,
    grantReconciliation: 'complete' as const,
    grantReconciliationMode: reconciled.grantReconciliationMode,
    observedGrants: reconciled.observedGrants,
    missingGrants: reconciled.missingGrants,
    unexpectedGrants: reconciled.unexpectedGrants,
    grantsVerifiedAt: reconciled.grantsVerifiedAt,
  };
}

function proofFailure(
  observation: Awaited<ReturnType<MicrosoftGraphClient['probeTenant']>>,
  expected: { tenantId: string; applicationId: string },
): ExecutorFailureCode | undefined {
  if (observation.tenantId !== expected.tenantId) return 'tenant_mismatch';
  if (observation.applicationId !== expected.applicationId) return 'application_token_invalid';
  return undefined;
}

async function fetchCredential(
  dependencies: ExecutorOperationDependencies,
): Promise<{ certificatePem: string; privateKeyPem: string } | ExecutorFailureCode> {
  try {
    return await dependencies.certificateProvider.getConfiguredCertificate();
  } catch (error) {
    return mappedFailure(error, 'credential');
  }
}

type IdentityFailureResult = { success: false; errorCode: IdentityFailureCode; reason?: IdentityFailureReason };

function identityFailed(errorCode: Exclude<IdentityFailureCode, 'identity_token_invalid'>): IdentityFailureResult {
  return { success: false, errorCode };
}

/** Every `identity_token_invalid` says why: the code alone covers a dozen different faults (#15047). */
function identityInvalid(reason: IdentityFailureReason): IdentityFailureResult {
  return { success: false, errorCode: 'identity_token_invalid', reason };
}

/** Only the two administrator-actionable identity outcomes survive; all else is invalid. */
function identityFailure(error: unknown): IdentityFailureResult {
  if (error instanceof MicrosoftIdentityFailure) {
    return error.code === 'identity_token_invalid'
      ? identityInvalid(error.reason ?? 'token_malformed')
      : identityFailed(error.code);
  }
  if (error instanceof MicrosoftTokenClientError) {
    return identityInvalid(error.code === 'token_provider_rejected' ? 'code_redemption_rejected' : 'code_redemption_failed');
  }
  return identityInvalid('token_malformed');
}

/**
 * Identity proof: redeem the v2 OIDC code at the expected tenant's authority
 * (or `organizations` when none is expected) and verify the id_token. Throws
 * the token-client / identity failure for the caller to map.
 */
async function proveAdministratorIdentity(
  tokenClient: MicrosoftTokenClient,
  input: { expectedTenantId: string | null; code: string; codeVerifier: string; nonce: string },
  dependencies: ExecutorOperationDependencies,
): Promise<VerifiedMicrosoftAdminIdentity> {
  const idToken: OpaqueIdentityToken = await tokenClient.exchangeAuthorizationCode({
    authority: input.expectedTenantId ?? ORGANIZATIONS_AUTHORITY,
    code: input.code,
    codeVerifier: input.codeVerifier,
  });
  return await dependencies.verifyIdentity(idToken, {
    expectedTenantId: input.expectedTenantId,
    clientId: dependencies.clientId,
    nonce: input.nonce,
  });
}

/**
 * Application proof: app-only token for exactly `tenantId`, organization probe,
 * and grant reconciliation. `finish` runs inside the same failure mapping so a
 * result-schema rejection is still reported as a probe failure.
 */
async function proveApplication<T>(
  tokenClient: MicrosoftTokenClient,
  input: { tenantId: string; correlationId: string },
  dependencies: ExecutorOperationDependencies,
  finish: (verified: ReturnType<typeof verifiedResult>) => T,
): Promise<T | ReturnType<typeof failed>> {
  const { tenantId } = input;
  try {
    const accessToken = await tokenClient.acquireGraphAppToken({ tenantId });
    const observation = await dependencies.graphClient.probeTenant({ tenantId, accessToken });
    const proofError = proofFailure(observation, {
      tenantId,
      applicationId: dependencies.clientId,
    });
    if (proofError) return failed(proofError);
    logGrantReconciliationSource(observation, input.correlationId);
    return finish(verifiedResult(observation));
  } catch (error) {
    return failed(mappedFailure(error, error instanceof MicrosoftTokenClientError ? 'application' : 'probe'));
  }
}

/**
 * Identity-first consent, phase 1. Proves who the administrator is and which
 * tenant they belong to; never acquires an application token or touches Graph,
 * and returns no token material.
 */
export async function verifyIdentityOperation(
  request: VerifyConsentIdentityRequest,
  dependencies: ExecutorOperationDependencies,
): Promise<VerifyConsentIdentityResult> {
  if (request.redirectUri !== dependencies.callbackUrl) return identityInvalid('callback_mismatch');
  if (request.expectedTenantId !== null && !CANONICAL_UUID.test(request.expectedTenantId)) {
    return identityInvalid('request_invalid');
  }
  const credential = await fetchCredential(dependencies);
  if (typeof credential === 'string') return identityFailed('credential_unavailable');
  let tokenClient: MicrosoftTokenClient | undefined;
  try {
    try {
      tokenClient = dependencies.createTokenClient(credential);
    } catch {
      return identityFailed('credential_unavailable');
    }
    let identity: VerifiedMicrosoftAdminIdentity;
    try {
      identity = await proveAdministratorIdentity(tokenClient, {
        expectedTenantId: request.expectedTenantId,
        code: request.authorizationCode,
        codeVerifier: request.codeVerifier,
        nonce: request.nonce,
      }, dependencies);
    } catch (error) {
      return identityFailure(error);
    }
    const result = verifyConsentIdentityResultSchema.safeParse({
      success: true,
      tenantId: identity.tenantId,
      administratorObjectId: identity.administratorObjectId,
      administratorUsername: identity.administratorUsername,
      verifiedAt: new Date().toISOString(),
    });
    return result.success ? result.data : identityInvalid('token_malformed');
  } finally {
    tokenClient = undefined;
    credential.certificatePem = '';
    credential.privateKeyPem = '';
  }
}

export async function retestOperation(
  request: RetestRequest,
  dependencies: ExecutorOperationDependencies,
): Promise<RetestResult> {
  if (!CANONICAL_UUID.test(request.tenantId)) return failed('tenant_mismatch');
  const credential = await fetchCredential(dependencies);
  if (typeof credential === 'string') return failed(credential);
  let tokenClient: MicrosoftTokenClient | undefined;
  try {
    try {
      tokenClient = dependencies.createTokenClient(credential);
    } catch {
      return failed('credential_unavailable');
    }
    return await proveApplication(tokenClient, {
      tenantId: request.tenantId,
      correlationId: request.correlationId,
    }, dependencies, (verified) => (
      retestResultSchema.parse(verified)
    ));
  } finally {
    tokenClient = undefined;
    credential.certificatePem = '';
    credential.privateKeyPem = '';
  }
}

export async function executeActionOperation(
  request: WriteActionRequest,
  dependencies: ExecutorOperationDependencies,
): Promise<WriteActionResult> {
  if (!CANONICAL_UUID.test(request.tenantId)) {
    return { success: false, errorCode: 'tenant_mismatch' };
  }

  let credential: { certificatePem: string; privateKeyPem: string };
  try {
    credential = await dependencies.certificateProvider.getConfiguredCertificate();
  } catch {
    return { success: false, errorCode: 'credential_unavailable' };
  }

  let tokenClient: MicrosoftTokenClient | undefined;
  try {
    try {
      tokenClient = dependencies.createTokenClient(credential);
    } catch {
      return { success: false, errorCode: 'credential_unavailable' };
    }
    let accessToken;
    try {
      accessToken = await tokenClient.acquireGraphAppToken({ tenantId: request.tenantId });
    } catch {
      return { success: false, errorCode: 'application_token_invalid' };
    }
    return writeActionResultSchema.parse(
      await executeGraphWriteAction(request.action, { accessToken, graphClient: dependencies.graphClient }),
    );
  } finally {
    tokenClient = undefined;
    credential.certificatePem = '';
    credential.privateKeyPem = '';
  }
}

export function createExecutorOperations(config: {
  clientId: string;
  callbackUrl: string;
  certificateProvider: PinnedCertificateProvider;
  graphClient: MicrosoftGraphClient;
}) {
  const dependencies: ExecutorOperationDependencies = {
    ...config,
    createTokenClient: (credential) => createMicrosoftTokenClient({
      clientId: config.clientId,
      callbackUrl: config.callbackUrl,
      ...credential,
    }),
    verifyIdentity: verifyMicrosoftAdminIdentity,
  };
  return {
    verifyIdentity: (request: VerifyConsentIdentityRequest) => verifyIdentityOperation(request, dependencies),
    retest: (request: RetestRequest) => retestOperation(request, dependencies),
    executeAction: (request: WriteActionRequest) => executeActionOperation(request, dependencies),
  };
}
