import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';

vi.mock('../aiTools', () => ({ getToolTier: vi.fn(() => 3) }));
vi.mock('../aiGuardrails', () => ({
  checkToolPermission: vi.fn(async () => null),
  checkPermissionRequirements: vi.fn(async () => null),
}));
// Tool catalog W01 PR B (#5216): the external-tool binding branch. Both
// loaders are mocked at the module boundary; the live-DB behaviour of the
// resolver is covered in toolSources/resolver.test.ts and the partner RLS
// integration suite.
vi.mock('../toolSources/resolver', () => ({
  loadTenantToolBindingState: vi.fn(async () => null),
  loadTenantToolForExecution: vi.fn(async () => null),
}));
vi.mock('../toolSources/guardrails', () => ({
  tenantToolPermissionRequirement: vi.fn((tier: number) => ({
    resource: 'external_tools',
    action: tier === 1 ? 'use' : 'write',
  })),
}));
vi.mock('./agentReleaseAuthority', () => ({
  checkAgentReleaseAuthority: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../tenantStatus', () => ({ getActiveOrgTenant: vi.fn(async () => ({ status: 'active' })) }));
vi.mock('./scriptReviewerAutonomy', () => ({
  revalidateScriptReviewerEvidence: vi.fn(async () => ({ ok: true })),
}));
const { refuseForeignTargetReleaseMock } = vi.hoisted(() => ({ refuseForeignTargetReleaseMock: vi.fn<(intent: unknown) => Promise<unknown>>(async () => null) }));
vi.mock('./intentTargetRelease', () => ({ refuseForeignTargetRelease: (intent: unknown) => refuseForeignTargetReleaseMock(intent) }));
vi.mock('./actorContext', () => ({
  buildAuthContextForIntent: vi.fn(async () => ({
    scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
    user: { id: 'user-1' }, principal: { kind: 'user_session' },
  })),
}));
// Wave 5 Part B (#3827): mocked wholesale, same treatment as
// checkAgentReleaseAuthority above — `policyDecidable.ts`'s real
// `validateAuthorizationKeys` transitively imports the FULL `../aiGuardrails`
// / `../aiTools` module surface (BLOCKED_TOOLS, TIER*_ACTIONS,
// requiresLiveSession, …), which this file's narrow per-collaborator mocks
// above don't provide. Its own classification behavior is unit-tested where
// it lives, policyDecidable.test.ts; this file only needs to prove
// `revalidateApprovedIntentForRelease` CONSULTS it and reacts to ok/rejected.
// B-W04 (#6158): the mcp_api origin rebuild (its own suite covers the internals).
vi.mock('../mcpPrincipalAuth', () => ({
  rebuildMcpOriginAuthContext: vi.fn(async () => ({
    auth: {
      principal: { kind: 'api_key', apiKeyId: 'key-1' },
      user: { id: 'user-1' },
      token: {},
      orgId: 'org-1',
      accessibleOrgIds: ['org-1'],
      canAccessOrg: (id: string) => id === 'org-1',
    },
    credential: { kind: 'api_key', scopes: ['ai:execute'] },
  })),
  checkMcpOriginReleaseAuthority: vi.fn(() => ({ ok: true })),
}));
vi.mock('./policyDecidable', () => ({
  validateAuthorizationKeys: vi.fn((keys: string[]) => ({ ok: keys, rejected: [] })),
}));
vi.mock('../../config/env', () => ({
  policyDecideEnabled: vi.fn(() => true),
}));
// #4442 W04 — the release-time schedule brake. Mocked at the module boundary:
// its own DB behaviour (baseline ∧ override, every unresolved lookup = not
// armed) is covered exhaustively in aiAgents/sweepActMode.test.ts.
vi.mock('../aiAgents/sweepActMode', () => ({
  checkSweepScheduleBrake: vi.fn(async () => ({ ok: true })),
}));
// Caller verification W05 (#6354): the consume step for the two protected M365
// tools. The gate, policy lookup and pinned-connection loader are mocked at the
// module boundary (their own behaviour is covered in callerVerification/*);
// these tests pin what release hands them and the exact failure shapes.
vi.mock('../../db', async (orig) => {
  const actual = await (orig as () => Promise<Record<string, unknown>>)();
  return {
    ...actual,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});
vi.mock('../callerVerification/gate', () => ({ requireCallerVerification: vi.fn(async () => undefined) }));
vi.mock('../callerVerification/policy', () => ({
  getEffectivePolicy: vi.fn(async () => ({ requiredTierResetPassword: 3, requiredTierDisableUser: 2 })),
}));
vi.mock('./callerTarget', async (orig) => {
  const actual = await (orig as () => Promise<Record<string, unknown>>)();
  return {
    ...actual,
    loadPinnedCallerBackend: vi.fn(async () => ({ backend: 'direct', connectionId: 'conn-1', tenantId: 'tenant-1', orgId: 'org-1' })),
  };
});

// Wisp W04a: the delegation ceiling at release for a chat-originated intent.
// Mocked at the module boundary; its own behaviour (enforceWispCeiling reuse,
// typed codes, audit, fail-closed) is covered in wisp/releaseCeiling.test.ts.
vi.mock('../wisp/releaseCeiling', () => ({
  checkWispCeilingForRelease: vi.fn(async (_intent: unknown, auth: unknown) => ({ ok: true, auth })),
}));
// The predicate and membership reads have their own suite (partnerAxisApprover.test.ts).
vi.mock('./partnerAxisApprover', () => ({
  resolveApproverAudience: vi.fn(async (): Promise<'full_partner' | 'partner_staff' | null> => 'full_partner'),
  isApproverInAudience: vi.fn(async () => true),
}));

// Records whether a call runs inside runWithUncachedPermissionsFor, so a mocked
// RBAC check can model "the fresh read denies, the stale cache allows".
const uncachedScope = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock('../permissions', async (orig) => {
  const actual = await (orig as () => Promise<Record<string, unknown>>)();
  return {
    ...actual,
    runWithUncachedPermissionsFor: vi.fn(async (userId: string, fn: () => Promise<unknown>) => {
      const previous = uncachedScope.userId;
      uncachedScope.userId = userId;
      try {
        return await fn();
      } finally {
        uncachedScope.userId = previous;
      }
    }),
  };
});

import { revalidateApprovedIntentForRelease } from './revalidateRelease';
import { isApproverInAudience, resolveApproverAudience } from './partnerAxisApprover';
import { checkWispCeilingForRelease } from '../wisp/releaseCeiling';
import { checkToolPermission, checkPermissionRequirements } from '../aiGuardrails';
import { loadTenantToolBindingState, loadTenantToolForExecution } from '../toolSources/resolver';
import { getToolTier } from '../aiTools';
import { checkAgentReleaseAuthority } from './agentReleaseAuthority';
import { validateAuthorizationKeys } from './policyDecidable';
import { policyDecideEnabled } from '../../config/env';
import { revalidateScriptReviewerEvidence } from './scriptReviewerAutonomy';
import { checkSweepScheduleBrake } from '../aiAgents/sweepActMode';
import { buildAuthContextForIntent } from './actorContext';
import { rebuildMcpOriginAuthContext, checkMcpOriginReleaseAuthority } from '../mcpPrincipalAuth';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../siteCeilingAccess';
import { requireCallerVerification } from '../callerVerification/gate';
import { loadPinnedCallerBackend } from './callerTarget';
import { CallerVerificationRequiredError, CallerVerificationValidationError } from '../callerVerification/errors';

/** Minimal ActionIntent shape the function actually reads. */
function intentFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'intent-1',
    orgId: 'org-1',
    requestedByUserId: 'user-1',
    originPrincipalKind: 'user_session',
    source: 'chat',
    actionName: 'm365_send_mail',
    arguments: {},
    argumentDigest: 'a'.repeat(64),
    riskTier: 3,
    ...overrides,
  } as never;
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());

describe('revalidateApprovedIntentForRelease digest recompute', () => {
  it('refuses with digest_mismatch when arguments do not hash to argumentDigest', async () => {
    // Simulates a write that bypassed the immutability trigger (superuser,
    // disabled trigger, restore-from-backup). Same error code as the existing
    // stored-string comparison — no new taxonomy.
    const args = { to: ['a@example.com'], subject: 's', bodyText: 'b' };
    const intent = intentFixture({
      arguments: args,
      argumentDigest: 'f'.repeat(64),      // deliberately NOT the real digest
    });
    const result = await revalidateApprovedIntentForRelease(
      intent,
      { boundArgumentDigest: 'f'.repeat(64) },   // approval agrees with the stored digest
    );
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
  });

  it('passes the recompute when arguments hash to argumentDigest', async () => {
    const args = { to: ['a@example.com'], subject: 's', bodyText: 'b' };
    const digest = computeArgumentDigest(canonicalizeArguments(args));
    const intent = intentFixture({ arguments: args, argumentDigest: digest });
    const result = await revalidateApprovedIntentForRelease(
      intent,
      { boundArgumentDigest: digest },
    );
    // Later checks (tier, actor) are exercised by this file's other tests;
    // assert only that we did not fail on the digest.
    if (result.ok === false) expect(result.errorCode).not.toBe('digest_mismatch');
  });
});

describe('revalidateApprovedIntentForRelease agent branch (wave 3b)', () => {
  const args = { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const agentIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    requestedByUserId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    source: 'ai_agent',
    actionName: 'manage_services',
    arguments: args,
    argumentDigest: digest,
    ...overrides,
  });

  it('consults checkAgentReleaseAuthority INSTEAD of checkToolPermission', async () => {
    const result = await revalidateApprovedIntentForRelease(
      agentIntent(),
      { boundArgumentDigest: digest },
    );

    expect(result.ok).toBe(true);
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
    // The RBAC check would deny the ai_agent principal anyway; the branch is
    // what makes agent release POSSIBLE. It must be skipped, not softened.
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('propagates the authority veto verbatim', async () => {
    vi.mocked(checkAgentReleaseAuthority).mockResolvedValueOnce({
      ok: false,
      errorCode: 'agent_policy_denied',
      details: { policy: 'current', reason: 'Agent is disabled' },
    });

    const result = await revalidateApprovedIntentForRelease(
      agentIntent(),
      { boundArgumentDigest: digest },
    );

    expect(result).toEqual({
      ok: false,
      errorCode: 'agent_policy_denied',
      details: { policy: 'current', reason: 'Agent is disabled' },
    });
  });

  it('propagates a kill-derived veto (kill_switch_engaged) verbatim, distinct from agent_policy_denied', async () => {
    // Wave-5A review fix (#3827): jobs/intentReleaseWorker.ts branches
    // specifically on this errorCode to PAUSE rather than terminally fail an
    // already-approved intent — this proves revalidateApprovedIntentForRelease
    // forwards it unchanged rather than collapsing it into agent_policy_denied.
    vi.mocked(checkAgentReleaseAuthority).mockResolvedValueOnce({
      ok: false,
      errorCode: 'kill_switch_engaged',
      details: { policy: 'snapshot', epoch: 7, reason: 'Autonomous AI agents are kill-switched (epoch 7)' },
    });

    const result = await revalidateApprovedIntentForRelease(
      agentIntent(),
      { boundArgumentDigest: digest },
    );

    expect(result).toEqual({
      ok: false,
      errorCode: 'kill_switch_engaged',
      details: { policy: 'snapshot', epoch: 7, reason: 'Autonomous AI agents are kill-switched (epoch 7)' },
    });
  });

  it('human intents still go through checkToolPermission, never the agent authority', async () => {
    const humanArgs = { to: ['a@example.com'], subject: 's', bodyText: 'b' };
    const humanDigest = computeArgumentDigest(canonicalizeArguments(humanArgs));
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ arguments: humanArgs, argumentDigest: humanDigest }),
      { boundArgumentDigest: humanDigest },
    );

    expect(result.ok).toBe(true);
    expect(checkToolPermission).toHaveBeenCalledTimes(1);
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease policy-evidence branch (wave 5b, #3827)', () => {
  const args = { deviceId: 'dev-1', action: 'disable', itemId: 'startup-1' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const POLICY_KEY = 'manage_startup_items:disable';

  const policyIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    requestedByUserId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    source: 'ai_agent',
    actionName: 'manage_startup_items',
    arguments: args,
    argumentDigest: digest,
    decidedVia: 'policy',
    policyDecisionState: 'authorized',
    policyAuthorizationKey: POLICY_KEY,
    policySnapshotDigest: 'd'.repeat(64),
    policyClassificationVersion: 1,
    policyReservationId: 'reservation-1',
    policyKillEpoch: 0,
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(policyDecideEnabled).mockReturnValue(true);
    vi.mocked(validateAuthorizationKeys).mockImplementation((keys: string[]) => ({ ok: keys, rejected: [] }));
  });

  it('routes a policy-decided intent (no winning approval row) to checkAgentReleaseAuthority instead of digest_mismatch', async () => {
    const result = await revalidateApprovedIntentForRelease(policyIntent(), null);

    expect(result.ok).toBe(true);
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
  });

  it('NEVER reads approval_requests state for the policy path — winningApproval stays null throughout', async () => {
    // The caller (intentReleaseWorker.ts) is what would query approval_requests;
    // this asserts the revalidation function itself takes no approval-row
    // shortcut for a policy-decided intent — it must not require, or
    // synthesize, one.
    const result = await revalidateApprovedIntentForRelease(policyIntent(), null);
    expect(result.ok).toBe(true);
  });

  it('a human-approved agent intent (decidedVia !== policy) with NO approval row still fails digest_mismatch — the branch is not accidentally widened', async () => {
    const result = await revalidateApprovedIntentForRelease(
      policyIntent({ decidedVia: null, policyDecisionState: 'human_required' }),
      null,
    );
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });

  it('a policy_decision_state that is not yet authorized (e.g. unattempted) with no approval row still fails digest_mismatch', async () => {
    const result = await revalidateApprovedIntentForRelease(
      policyIntent({ policyDecisionState: 'unattempted' }),
      null,
    );
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
  });

  it('a policy-decided intent WITH a winning approval row present takes the ordinary human path (defense-in-depth: never both)', async () => {
    const result = await revalidateApprovedIntentForRelease(policyIntent(), { boundArgumentDigest: digest });
    expect(result.ok).toBe(true);
    // isPolicyDecided is false whenever winningApproval is non-null, so the
    // (a) human check ran on it — proven by checkAgentReleaseAuthority still
    // being reached via the agent branch below it (requestingAgentRunId is
    // set), same call either way; the load-bearing assertion is the digest
    // path above did not throw digest_mismatch.
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
  });

  describe('provenance completeness', () => {
    it.each([
      ['policyAuthorizationKey', { policyAuthorizationKey: null }],
      ['policySnapshotDigest', { policySnapshotDigest: null }],
      ['policyClassificationVersion', { policyClassificationVersion: null }],
      ['policyReservationId', { policyReservationId: null }],
      ['policyKillEpoch', { policyKillEpoch: null }],
    ])('fails policy_authorization_revoked when %s is missing', async (_name, overrides) => {
      const result = await revalidateApprovedIntentForRelease(policyIntent(overrides), null);
      expect(result).toMatchObject({ ok: false, errorCode: 'policy_authorization_revoked' });
      expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
    });

    // Review fix: `requestingAgentRunId` must be REQUIRED by `isPolicyDecided`,
    // not merely a side-effect of a real policy decision always setting it.
    // Without the fix, a row with the three policy-shaped columns set but no
    // run would skip BOTH the (a) human approval-row gate AND the entire
    // evidence/authority branch (both live inside
    // `if (intent.requestingAgentRunId)`), falling all the way through to
    // plain user RBAC on no approval row and no policy evidence at all —
    // exactly the tamper shape (a2)'s defense-in-depth exists to catch.
    it('fails digest_mismatch — NOT the policy-decided branch — when requestingAgentRunId is null despite policy-shaped columns', async () => {
      const result = await revalidateApprovedIntentForRelease(
        policyIntent({ requestingAgentRunId: null, originPrincipalKind: 'user_session' }),
        null,
      );
      expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
      expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
      expect(checkToolPermission).not.toHaveBeenCalled();
    });
  });

  it('fails policy_authorization_revoked when the flag has since been turned off', async () => {
    vi.mocked(policyDecideEnabled).mockReturnValue(false);

    const result = await revalidateApprovedIntentForRelease(policyIntent(), null);

    expect(result).toMatchObject({ ok: false, errorCode: 'policy_authorization_revoked' });
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });

  it('fails policy_authorization_revoked, terminal, when the registry no longer has the key', async () => {
    vi.mocked(validateAuthorizationKeys).mockReturnValue({
      ok: [],
      rejected: [{ key: POLICY_KEY, reason: 'not registered in POLICY_DECIDABLE_TIER3' }],
    });

    const result = await revalidateApprovedIntentForRelease(policyIntent(), null);

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'policy_authorization_revoked',
      details: { key: POLICY_KEY },
    });
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #4442 W04 Task 7 — the release-time schedule brake.
//
// Replacing the CREATION gate cannot revoke an intent that is already
// `approved`; only a release-time re-read can. This is the ORDINARY brake an
// operator reaches for.
// ---------------------------------------------------------------------------
describe('revalidateApprovedIntentForRelease sweep act brake (#4442 W04)', () => {
  const args = { deviceId: 'dev-1', action: 'restart', serviceName: 'Spooler' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));

  const sweepIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    requestedByUserId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    source: 'ai_agent',
    actionName: 'manage_services',
    arguments: args,
    argumentDigest: digest,
    triggerKind: 'sweep_finding',
    triggerKey: 'sweep:service_down:Spooler',
    scopeKind: 'device',
    scopeDeviceId: 'dev-1',
    decidedVia: 'policy',
    policyDecisionState: 'authorized',
    policyAuthorizationKey: 'manage_services:restart',
    policySnapshotDigest: 'd'.repeat(64),
    policyClassificationVersion: 1,
    policyReservationId: 'reservation-1',
    policyKillEpoch: 0,
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(policyDecideEnabled).mockReturnValue(true);
    vi.mocked(validateAuthorizationKeys).mockImplementation((keys: string[]) => ({ ok: keys, rejected: [] }));
    vi.mocked(checkSweepScheduleBrake).mockResolvedValue({ ok: true });
  });

  it('a sweep-minted, policy-decided intent whose schedule is still armed releases', async () => {
    const result = await revalidateApprovedIntentForRelease(sweepIntent(), null);

    expect(result.ok).toBe(true);
    expect(checkSweepScheduleBrake).toHaveBeenCalledTimes(1);
  });

  it('a sweep-minted intent whose act mode was turned off between decide and release is refused agent_policy_denied', async () => {
    vi.mocked(checkSweepScheduleBrake).mockResolvedValue({ ok: false, reason: 'sweep act mode is no longer armed for this organization' });

    const result = await revalidateApprovedIntentForRelease(sweepIntent(), null);

    expect(result).toEqual({
      ok: false,
      errorCode: 'agent_policy_denied',
      details: { reason: 'sweep act mode is no longer armed for this organization' },
    });
  });

  it('an ALERT-triggered policy-decided intent takes no new query at all', async () => {
    const result = await revalidateApprovedIntentForRelease(
      sweepIntent({ triggerKind: 'alert', triggerKey: 'alert:Disk Low', scopeKind: null, scopeDeviceId: null }),
      null,
    );

    expect(result.ok).toBe(true);
    expect(checkSweepScheduleBrake).not.toHaveBeenCalled();
  });

  it('a sweep intent a HUMAN approved is NOT subject to the brake — a human decision is not policy autonomy', async () => {
    vi.mocked(checkSweepScheduleBrake).mockResolvedValue({ ok: false, reason: 'disarmed' });

    const result = await revalidateApprovedIntentForRelease(
      sweepIntent({ decidedVia: null, policyDecisionState: 'human_required' }),
      { boundArgumentDigest: digest },
    );

    expect(result.ok).toBe(true);
    expect(checkSweepScheduleBrake).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease ticket-autonomy branch (P2-4 Task A3, #4191)', () => {
  const args = { action: 'draft', ticketId: 'ticket-1', kind: 'draftReply', body: 'hi' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));

  const ticketAutonomyIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    requestedByUserId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    source: 'ai_agent',
    actionName: 'manage_tickets',
    arguments: args,
    argumentDigest: digest,
    decidedVia: 'ticket_autonomy',
    // Deliberately NO policy* provenance columns — a ticket_autonomy row is
    // never produced by `runAuthorizeTransaction` (policyDecide.ts), so it
    // never carries them. checkPolicyDecisionEvidence must never run for it.
    policyDecisionState: 'human_required',
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(policyDecideEnabled).mockReturnValue(true);
    vi.mocked(validateAuthorizationKeys).mockImplementation((keys: string[]) => ({ ok: keys, rejected: [] }));
  });

  it('routes a ticket_autonomy-decided intent (no winning approval row) to checkAgentReleaseAuthority instead of digest_mismatch', async () => {
    const result = await revalidateApprovedIntentForRelease(ticketAutonomyIntent(), null);

    expect(result.ok).toBe(true);
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
  });

  it('never runs the policy-evidence check for a ticket_autonomy row — absent policy* columns do not fail policy_authorization_revoked', async () => {
    const result = await revalidateApprovedIntentForRelease(
      ticketAutonomyIntent({
        policyAuthorizationKey: null,
        policySnapshotDigest: null,
        policyClassificationVersion: null,
        policyReservationId: null,
        policyKillEpoch: null,
      }),
      null,
    );
    expect(result.ok).toBe(true);
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
  });

  it('a ticket_autonomy row with a winning approval row present takes the ordinary human path (defense-in-depth: never both)', async () => {
    const result = await revalidateApprovedIntentForRelease(ticketAutonomyIntent(), { boundArgumentDigest: digest });
    expect(result.ok).toBe(true);
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
  });

  it('fails digest_mismatch — NOT the ticket-autonomy branch — when requestingAgentRunId is null despite decidedVia ticket_autonomy', async () => {
    const result = await revalidateApprovedIntentForRelease(
      ticketAutonomyIntent({ requestingAgentRunId: null, originPrincipalKind: 'user_session' }),
      null,
    );
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease script_reviewer branch (AI script authoring W04, #5612)', () => {
  const args = { proposalId: 'prop-1', deviceIds: ['dev-1'] };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const laneIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'run_script',
    arguments: args,
    argumentDigest: digest,
    decidedVia: 'script_reviewer',
    scriptReviewerEvidence: { proposalId: 'prop-1', reviewId: 'rev-1' },
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(revalidateScriptReviewerEvidence).mockResolvedValue({ ok: true });
  });

  it('a CHAT-origin lane intent releases with NO approval row, through user RBAC', async () => {
    const result = await revalidateApprovedIntentForRelease(
      laneIntent({ requestedByUserId: 'user-1', requestingAgentRunId: null }),
      null,
    );
    expect(result).toMatchObject({ ok: true });
    expect(revalidateScriptReviewerEvidence).toHaveBeenCalledTimes(1);
    // Chat origin: the ordinary live RBAC re-check still runs.
    expect(checkToolPermission).toHaveBeenCalledTimes(1);
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });

  it('an AGENT-origin lane intent releases with NO approval row, through structural agent authority', async () => {
    const result = await revalidateApprovedIntentForRelease(
      laneIntent({
        requestedByUserId: null,
        requestingAgentRunId: 'run-1',
        originPrincipalKind: 'ai_agent',
        originPrincipalId: 'agent-1',
        source: 'ai_agent',
      }),
      null,
    );
    expect(result).toMatchObject({ ok: true });
    expect(revalidateScriptReviewerEvidence).toHaveBeenCalledTimes(1);
    expect(checkAgentReleaseAuthority).toHaveBeenCalledTimes(1);
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('a revoked lane fails with lane_revoked and the specific reason, before any other check', async () => {
    vi.mocked(revalidateScriptReviewerEvidence).mockResolvedValue({ ok: false, reason: 'lane_open' });
    const result = await revalidateApprovedIntentForRelease(
      laneIntent({ requestedByUserId: 'user-1', requestingAgentRunId: null }),
      null,
    );
    expect(result).toEqual({ ok: false, errorCode: 'lane_revoked', details: { reason: 'lane_open' } });
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('a lane row WITH a winning approval row present takes the ordinary human path (never both)', async () => {
    const result = await revalidateApprovedIntentForRelease(
      laneIntent({ requestedByUserId: 'user-1', requestingAgentRunId: null }),
      { boundArgumentDigest: digest },
    );
    expect(result).toMatchObject({ ok: true });
    expect(revalidateScriptReviewerEvidence).not.toHaveBeenCalled();
  });

  it('REGRESSION: a ticket_autonomy intent with NO run id is still refused — the widening is lane-only', async () => {
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ decidedVia: 'ticket_autonomy', requestingAgentRunId: null, arguments: args, argumentDigest: digest }),
      null,
    );
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
    expect(revalidateScriptReviewerEvidence).not.toHaveBeenCalled();
  });

  it('REGRESSION: a policy intent with NO run id is still refused', async () => {
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ decidedVia: 'policy', policyDecisionState: 'authorized', requestingAgentRunId: null, arguments: args, argumentDigest: digest }),
      null,
    );
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
    expect(revalidateScriptReviewerEvidence).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease external tool branch (tool catalog W01 PR B, #5216)', () => {
  const TOOL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const args = { name: 'Printer 3', companyId: 42 };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const externalIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'hudu__create_asset',
    arguments: args,
    argumentDigest: digest,
    riskTier: 3,
    approvalScope: 'supervised',
    toolSourceToolId: TOOL_ID,
    toolRevision: 'rev-7',
    ...overrides,
  });
  const liveState = (overrides: { tool?: Record<string, unknown>; source?: Record<string, unknown> } = {}) => ({
    tool: { id: TOOL_ID, enabled: true, removedAt: null, revision: 'rev-7', tier: 3, ...overrides.tool },
    source: { id: 'src-1', status: 'active', ...overrides.source },
  });
  const descriptor = { id: TOOL_ID, qualifiedName: 'hudu__create_asset', tier: 3, revision: 'rev-7' };

  beforeEach(() => {
    vi.mocked(loadTenantToolBindingState).mockResolvedValue(liveState() as never);
    vi.mocked(loadTenantToolForExecution).mockResolvedValue({ descriptor, source: {} } as never);
  });

  it('releases when the live row is enabled, the source active and the revision unchanged — and hands back the descriptor', async () => {
    const result = await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tenantTool).toBe(descriptor);
    // The core registry is never consulted for a qualified name: it would
    // answer `undefined` and fail the release as tier_escalated.
    expect(getToolTier).not.toHaveBeenCalled();
    expect(checkToolPermission).not.toHaveBeenCalled();
    // RBAC is the external_tools:write grant, re-checked against the REBUILT
    // auth, not the caller's stale one.
    expect(checkPermissionRequirements).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'user-1' } }),
      [{ resource: 'external_tools', action: 'write' }],
    );
    // The dispatch-time reload re-applies the owner predicate for the actor.
    expect(loadTenantToolForExecution).toHaveBeenCalledWith(TOOL_ID, expect.objectContaining({ user: { id: 'user-1' } }));
  });

  it('refuses with external_tool_drift when the tool revision changed since approval', async () => {
    vi.mocked(loadTenantToolBindingState).mockResolvedValue(liveState({ tool: { revision: 'rev-8' } }) as never);
    const result = await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'external_tool_drift' });
    expect(loadTenantToolForExecution).not.toHaveBeenCalled();
  });

  it('refuses with external_tool_disabled when the tool is disabled, removed, or gone', async () => {
    vi.mocked(loadTenantToolBindingState).mockResolvedValueOnce(liveState({ tool: { enabled: false } }) as never);
    expect(await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'external_tool_disabled' });

    vi.mocked(loadTenantToolBindingState).mockResolvedValueOnce(liveState({ tool: { removedAt: new Date() } }) as never);
    expect(await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'external_tool_disabled' });

    vi.mocked(loadTenantToolBindingState).mockResolvedValueOnce(null);
    expect(await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'external_tool_disabled' });
  });

  it('refuses with external_tool_source_unavailable when the source is in error or disabled', async () => {
    for (const status of ['error', 'disabled']) {
      vi.mocked(loadTenantToolBindingState).mockResolvedValueOnce(liveState({ source: { status } }) as never);
      expect(await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest }))
        .toMatchObject({ ok: false, errorCode: 'external_tool_source_unavailable' });
    }
  });

  it('refuses with external_tool_disabled when the actor-scoped dispatch reload resolves nothing (kill switch / owner mismatch)', async () => {
    vi.mocked(loadTenantToolForExecution).mockResolvedValue(null);
    const result = await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'external_tool_disabled' });
  });

  it('refuses with rbac_denied when the rebuilt actor no longer holds external_tools:write', async () => {
    vi.mocked(checkPermissionRequirements).mockResolvedValueOnce('Missing permission: external_tools:write');
    const result = await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'rbac_denied' });
  });

  it('a THROWN binding load fails closed as external_tool_check_failed, never escaping to strand the claimed intent', async () => {
    vi.mocked(loadTenantToolBindingState).mockRejectedValueOnce(new Error('connection terminated'));
    const result = await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'external_tool_check_failed' });
    // Distinct from a real revocation: an operator scanning error_code must be
    // able to tell an infrastructure fault from a disabled tool.
    expect(result).not.toMatchObject({ errorCode: 'external_tool_disabled' });
  });

  it('a THROWN actor-scoped reload fails closed as external_tool_check_failed too', async () => {
    vi.mocked(loadTenantToolForExecution).mockRejectedValueOnce(new Error('redis blip'));
    const result = await revalidateApprovedIntentForRelease(externalIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'external_tool_check_failed' });
  });

  it('refuses a malformed binding (tool id without a revision) instead of trusting it', async () => {
    const result = await revalidateApprovedIntentForRelease(externalIntent({ toolRevision: null }), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'external_tool_drift' });
    expect(loadTenantToolBindingState).not.toHaveBeenCalled();
  });

  it('leaves the core path untouched — no tenantTool on a core release', async () => {
    const coreArgs = { to: ['a@example.com'] };
    const coreDigest = computeArgumentDigest(canonicalizeArguments(coreArgs));
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ arguments: coreArgs, argumentDigest: coreDigest, toolSourceToolId: null, toolRevision: null }),
      { boundArgumentDigest: coreDigest },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tenantTool).toBeUndefined();
    expect(loadTenantToolBindingState).not.toHaveBeenCalled();
    expect(getToolTier).toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease target org', () => {
  const args = { deviceId: 'd1' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const refusal = { ok: false, errorCode: 'target_org_changed', details: { reason: 'elsewhere' } };
  const release = (overrides: Record<string, unknown> = {}) => revalidateApprovedIntentForRelease(
    intentFixture({ actionName: 'execute_command', arguments: args, argumentDigest: digest, ...overrides }),
    { boundArgumentDigest: digest },
  );

  it('returns the refusal as-is, before RBAC, for a person and for an agent', async () => {
    refuseForeignTargetReleaseMock.mockResolvedValueOnce(refusal);
    expect(await release()).toEqual(refusal);
    expect(checkToolPermission).not.toHaveBeenCalled();
    refuseForeignTargetReleaseMock.mockResolvedValueOnce(refusal);
    expect(await release({ requestingAgentRunId: 'run-1' })).toEqual(refusal);
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });

  it('goes on when the target is where it was approved', async () => {
    expect((await release()).ok).toBe(true);
    expect(refuseForeignTargetReleaseMock).toHaveBeenCalledWith(expect.objectContaining({ actionName: 'execute_command', orgId: 'org-1' }));
  });
});

describe('revalidateApprovedIntentForRelease invoked-flow branch (W5 PR C, #5220)', () => {
  const FLOW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const PUB_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const args = { inputs: { count: 3 }, orgId: null, idempotencyKey: null };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const flowIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'flow__disk_cleanup', arguments: args, argumentDigest: digest, riskTier: 3, approvalScope: 'supervised',
    toolSourceToolId: null, invokedFlowId: FLOW_ID, toolRevision: `flowpub:${PUB_ID}`, ...overrides,
  });

  it('never consults the core registry; the requester must still hold automations.write', async () => {
    const result = await revalidateApprovedIntentForRelease(flowIntent(), { boundArgumentDigest: digest });
    expect(result.ok).toBe(true);
    expect(getToolTier).not.toHaveBeenCalled();
    expect(refuseForeignTargetReleaseMock).not.toHaveBeenCalled();
    expect(checkToolPermission).not.toHaveBeenCalled();
    expect(checkPermissionRequirements).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'user-1' } }),
      [{ resource: 'automations', action: 'write' }],
    );
    expect(loadTenantToolBindingState).not.toHaveBeenCalled();
  });

  it('refuses rbac_denied when the requester lost automations.write', async () => {
    vi.mocked(checkPermissionRequirements).mockResolvedValueOnce('Missing permission: automations:write');
    expect(await revalidateApprovedIntentForRelease(flowIntent(), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'rbac_denied' });
  });

  it('a binding without a flowpub revision is flow_tool_changed', async () => {
    expect(await revalidateApprovedIntentForRelease(flowIntent({ toolRevision: 'rev-1' }), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'flow_tool_changed' });
  });

  it('a flow tool name without the binding is flow_tool_changed (never tier_escalated through the registry)', async () => {
    expect(await revalidateApprovedIntentForRelease(flowIntent({ invokedFlowId: null, toolRevision: null }), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'flow_tool_changed' });
    expect(getToolTier).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease partner-axis approver', () => {
  const args = { action: 'delete', scheduleId: '00000000-0000-4000-8000-0000000000b1' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const scheduleDelete = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'manage_ai_agent_schedules',
    arguments: args,
    argumentDigest: digest,
    decidedByUserId: 'approver-1',
    ...overrides,
  });

  beforeEach(() => {
    vi.mocked(resolveApproverAudience).mockResolvedValue('full_partner');
    vi.mocked(isApproverInAudience).mockResolvedValue(true);
  });

  it('refuses when the approver no longer holds the partner axis', async () => {
    vi.mocked(isApproverInAudience).mockResolvedValue(false);
    const result = await revalidateApprovedIntentForRelease(scheduleDelete(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'approver_scope_required' });
    // No session at a release: the live membership decides.
    expect(isApproverInAudience).toHaveBeenCalledWith('full_partner', 'approver-1', expect.objectContaining({ orgId: 'org-1' }));
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('refuses an intent with no recorded approver', async () => {
    const result = await revalidateApprovedIntentForRelease(scheduleDelete({ decidedByUserId: null }), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'approver_scope_required' });
    expect(isApproverInAudience).not.toHaveBeenCalled();
  });

  it('refuses under its own code, and does not throw, when the membership read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(isApproverInAudience).mockRejectedValue(new Error('db down'));
    const result = await revalidateApprovedIntentForRelease(scheduleDelete(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'approver_scope_check_failed' });
    // The raw error goes to the log and Sentry, never into the intent's stored details.
    expect(JSON.stringify(result)).not.toContain('db down');
  });

  it('releases for a partner-axis approver', async () => {
    const result = await revalidateApprovedIntentForRelease(scheduleDelete(), { boundArgumentDigest: digest });
    expect(result.ok).toBe(true);
    expect(isApproverInAudience).toHaveBeenCalledWith('full_partner', 'approver-1', expect.objectContaining({ orgId: 'org-1' }));
  });

  it("an override delete keeps today's rule: no membership read", async () => {
    vi.mocked(resolveApproverAudience).mockResolvedValue(null);
    const result = await revalidateApprovedIntentForRelease(scheduleDelete(), { boundArgumentDigest: digest });
    expect(result.ok).toBe(true);
    expect(isApproverInAudience).not.toHaveBeenCalled();
  });

  it('refuses the partner\'s own action when the organization approved it', async () => {
    vi.mocked(resolveApproverAudience).mockResolvedValue('partner_staff');
    vi.mocked(isApproverInAudience).mockResolvedValue(false);
    const voidArgs = { action: 'void', invoiceId: '00000000-0000-4000-8000-0000000000b2' };
    const voidDigest = computeArgumentDigest(canonicalizeArguments(voidArgs));
    const invoiceVoid = intentFixture({
      actionName: 'manage_invoices', arguments: voidArgs, argumentDigest: voidDigest, decidedByUserId: 'approver-1', approvalScope: 'four_eyes',
    });
    expect(await revalidateApprovedIntentForRelease(invoiceVoid, { boundArgumentDigest: voidDigest }))
      .toMatchObject({ ok: false, errorCode: 'partner_approver_required' });
    expect(isApproverInAudience).toHaveBeenCalledWith('partner_staff', 'approver-1', expect.objectContaining({ orgId: 'org-1', actionName: 'manage_invoices' }));
    vi.mocked(isApproverInAudience).mockResolvedValue(true);
    expect((await revalidateApprovedIntentForRelease(invoiceVoid, { boundArgumentDigest: voidDigest })).ok).toBe(true);
  });

  it('never consults the predicate for an action outside the registry', async () => {
    const update = { action: 'update', scheduleId: 'x' };
    const updateDigest = computeArgumentDigest(canonicalizeArguments(update));
    const result = await revalidateApprovedIntentForRelease(intentFixture({
      actionName: 'manage_ai_agent_schedules',
      arguments: update,
      argumentDigest: updateDigest,
    }), { boundArgumentDigest: updateDigest });
    expect(result.ok).toBe(true);
    expect(resolveApproverAudience).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease org-wide governance site ceiling', () => {
  const args = { userPrincipalName: 'victim@contoso.test' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const governanceIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'm365_disable_user',
    arguments: args,
    argumentDigest: digest,
    targetEntraTenantId: '22222222-2222-4222-8222-222222222222',
    targetEntraOid: '33333333-3333-4333-8333-333333333333',
    targetConnectionRef: '44444444-4444-4444-8444-444444444444',
    ...overrides,
  });

  /**
   * Defence in depth behind the raise gate in intentService.ts: the ceiling is
   * re-derived LIVE here (actorContext rebuilds allowedSiteIds from the DB),
   * so a requester who was unrestricted when they raised the intent and has
   * since been confined to a site does not get the approved identity-tenant
   * mutation released on their behalf.
   */
  it('refuses release when the requester has SINCE become site-restricted', async () => {
    vi.mocked(buildAuthContextForIntent).mockResolvedValueOnce({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      user: { id: 'user-1' }, principal: { kind: 'user_session' },
      allowedSiteIds: ['site-1'],
    } as never);

    const result = await revalidateApprovedIntentForRelease(
      governanceIntent(),
      { boundArgumentDigest: digest },
    );

    expect(result).toEqual({
      ok: false,
      errorCode: 'site_ceiling',
      details: { reason: SITE_CEILING_WRITE_DENIED_MESSAGE },
    });
    // The refusal stands on its own — it does not depend on RBAC also failing.
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('refuses release when the rebuilt context carries an exact-DEVICE ceiling', async () => {
    vi.mocked(buildAuthContextForIntent).mockResolvedValueOnce({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      user: { id: 'user-1' }, principal: { kind: 'user_session' },
      allowedDeviceIds: ['device-1'],
    } as never);

    const result = await revalidateApprovedIntentForRelease(
      governanceIntent({ actionName: 'google_suspend_user' }),
      { boundArgumentDigest: digest },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'site_ceiling' });
  });

  it('releases the same intent for a still-UNRESTRICTED requester', async () => {
    // Control: the default actorContext mock carries no ceiling at all.
    const result = await revalidateApprovedIntentForRelease(
      governanceIntent(),
      { boundArgumentDigest: digest },
    );
    expect(result).toMatchObject({ ok: true });
  });

  it('does not gate a NON-governance tool for a site-restricted requester', async () => {
    // Control on the other axis: a site ceiling is normal for device work and
    // must not become a blanket release refusal.
    vi.mocked(buildAuthContextForIntent).mockResolvedValueOnce({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      user: { id: 'user-1' }, principal: { kind: 'user_session' },
      allowedSiteIds: ['site-1'],
    } as never);
    const plainArgs = { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' };
    const plainDigest = computeArgumentDigest(canonicalizeArguments(plainArgs));

    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ actionName: 'manage_services', arguments: plainArgs, argumentDigest: plainDigest }),
      { boundArgumentDigest: plainDigest },
    );
    expect(result).toMatchObject({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// Recipe Library E4 (#6169) — release of a plan-approved child effect.
//
// Modelled on the script lane: no approval_requests row by construction, and
// admitted only because a stronger, row-backed proof — plan membership at the
// task's LIVE revision — revalidates against CURRENT state here, inside
// release. `decided_via = 'plan_approval'` alone authorizes nothing.
// ---------------------------------------------------------------------------

vi.mock('../aiOperator/planApproval', () => ({
  checkPlanEffectMembershipSystem: vi.fn(),
  loadTaskAgentToolAllowlists: vi.fn(async () => ({ snapshot: ['google_suspend_user'], live: ['google_suspend_user'] })),
  checkToolCeiling: vi.fn(() => ({ ok: true })),
}));
import {
  checkPlanEffectMembershipSystem,
  checkToolCeiling,
} from '../aiOperator/planApproval';

describe('revalidateApprovedIntentForRelease: decided_via = plan_approval (E4)', () => {
  const args = { userEmail: 'dana@customer.example', reason: 'offboarding' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const planChild = (overrides: Record<string, unknown> = {}) => intentFixture({
    requestedByUserId: 'u-approver',
    decidedByUserId: 'u-approver',
    source: 'mcp_api',
    actionName: 'google_suspend_user',
    arguments: args,
    argumentDigest: digest,
    decidedVia: 'plan_approval',
    taskId: 't1',
    taskStepKey: 'offboard',
    operationKey: 'offboard:google_suspend_user:c1:r2:n3',
    ...overrides,
  });
  const member = { ok: true, approvalId: 'p1', approverUserId: 'u-approver', approvedAssuranceLevel: 3, planRevision: 2, idempotencyClass: 'idempotent' };
  const refuse = (refusal: string) => ({ ok: false, refusal, detail: refusal });

  it('ADMITS a child that is still a member of a still-approved plan, with NO approval row', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(member as never);
    const res = await revalidateApprovedIntentForRelease(planChild(), null);
    expect(res.ok).toBe(true);
    expect(checkPlanEffectMembershipSystem).toHaveBeenCalledWith(expect.objectContaining({
      orgId: 'org-1', taskId: 't1', ordinal: 3, toolName: 'google_suspend_user', argumentDigest: digest,
      taskStepKey: 'offboard', operationKey: 'offboard:google_suspend_user:c1:r2:n3',
    }));
  });

  it.each(['plan_superseded', 'revision_moved', 'plan_expired', 'argument_digest_mismatch',
    'effect_set_digest_mismatch', 'operation_identity_mismatch', 'plan_approval_missing'])(
    'REFUSES with plan_approval_revoked when membership says %s', async (refusal) => {
      vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(refuse(refusal) as never);
      expect(await revalidateApprovedIntentForRelease(planChild(), null))
        .toMatchObject({ ok: false, errorCode: 'plan_approval_revoked', details: { refusal } });
    },
  );

  it('requires membership EVEN WHEN an approval row exists — a row never substitutes for the plan', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(refuse('plan_superseded') as never);
    expect(await revalidateApprovedIntentForRelease(planChild(), { boundArgumentDigest: digest }))
      .toMatchObject({ ok: false, errorCode: 'plan_approval_revoked' });
  });

  it('REFUSES when the tool left the agent allowlist after approval (narrowed policy revokes)', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(member as never);
    vi.mocked(checkToolCeiling).mockReturnValueOnce({ ok: false, detail: 'not in current allowlist' } as never);
    expect(await revalidateApprovedIntentForRelease(planChild(), null))
      .toMatchObject({ ok: false, errorCode: 'tool_not_in_agent_allowlist' });
  });

  it('REFUSES when the recorded approver is not the plan\'s approver', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue({ ...member, approverUserId: 'someone-else' } as never);
    expect(await revalidateApprovedIntentForRelease(planChild(), null))
      .toMatchObject({ ok: false, errorCode: 'plan_approval_revoked' });
  });

  it('REFUSES an agent-run-attributed row claiming plan_approval (children are human-shaped)', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(member as never);
    expect(await revalidateApprovedIntentForRelease(planChild({ requestingAgentRunId: 'run-1', requestedByUserId: null }), null))
      .toMatchObject({ ok: false, errorCode: 'plan_approval_revoked' });
  });

  it('REFUSES a task-less row claiming plan_approval', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(member as never);
    expect(await revalidateApprovedIntentForRelease(planChild({ taskId: null, taskStepKey: null, operationKey: null }), null))
      .toMatchObject({ ok: false, errorCode: 'plan_approval_revoked' });
  });

  it('still recomputes the argument digest from stored arguments (check a2)', async () => {
    vi.mocked(checkPlanEffectMembershipSystem).mockResolvedValue(member as never);
    const res = await revalidateApprovedIntentForRelease(
      planChild({ arguments: { userEmail: 'someone-else@customer.example', reason: 'offboarding' } }), null,
    );
    expect(res).toMatchObject({ ok: false, errorCode: 'digest_mismatch' });
  });

  it('a human-decided intent without decided_via=plan_approval and no approval row still fails (a)', async () => {
    const res = await revalidateApprovedIntentForRelease(planChild({ decidedVia: 'session_tap' }), null);
    expect(res).toMatchObject({ ok: false, errorCode: 'digest_mismatch' });
    expect(checkPlanEffectMembershipSystem).not.toHaveBeenCalled();
  });

  it('the PLAN intent itself takes the ordinary approval-row path', async () => {
    const res = await revalidateApprovedIntentForRelease(
      intentFixture({ actionName: 'operator_plan', arguments: {}, argumentDigest: computeArgumentDigest(canonicalizeArguments({})), decidedVia: 'session_tap' }),
      null,
    );
    expect(res).toMatchObject({ ok: false, errorCode: 'digest_mismatch' });
    expect(checkPlanEffectMembershipSystem).not.toHaveBeenCalled();
  });
});


// ---------------------------------------------------------------------------
// Caller verification W05 (#6354): consume step for m365_disable_user /
// m365_reset_password, after every other release check passed.
// ---------------------------------------------------------------------------
describe('revalidateApprovedIntentForRelease caller verification consume (#6354 W05)', () => {
  const args = { userIdentifier: 'victim@contoso.test', reason: 'r' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const TENANT = '22222222-2222-4222-8222-222222222222';
  const OID = '33333333-3333-4333-8333-333333333333';
  const protectedIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'm365_disable_user',
    arguments: args,
    argumentDigest: digest,
    targetEntraTenantId: TENANT,
    targetEntraOid: OID,
    targetConnectionRef: '44444444-4444-4444-8444-444444444444',
    ...overrides,
  });
  const refusalPayload = (reason: string, extra: Record<string, unknown> = {}) => ({
    orgId: 'org-1', contactId: null, action: 'disable_user' as const, requiredTier: 2,
    reason: reason as never, latest: null, ...extra,
  });

  it.each([
    ['m365_disable_user', 'disable_user', 2],
    ['m365_reset_password', 'reset_password', 3],
  ])('%s consumes through the gate with the pinned subject, intent id and the pinned connection tenant', async (actionName, action) => {
    const result = await revalidateApprovedIntentForRelease(protectedIntent({ actionName }), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: true });
    expect(requireCallerVerification).toHaveBeenCalledTimes(1);
    expect(requireCallerVerification).toHaveBeenCalledWith({
      orgId: 'org-1', action,
      target: { entraTenantId: TENANT, entraOid: OID },
      backendTenantId: 'tenant-1',
      technicianUserId: 'user-1',
      intentId: 'intent-1',
      mode: 'consume',
    });
    expect(loadPinnedCallerBackend).toHaveBeenCalledWith('org-1', '44444444-4444-4444-8444-444444444444');
  });

  it('a typed gate refusal returns the exact failure shape carrying the gate payload', async () => {
    const payload = refusalPayload('no_fresh_verification');
    vi.mocked(requireCallerVerification).mockRejectedValueOnce(new CallerVerificationRequiredError(payload));
    const result = await revalidateApprovedIntentForRelease(protectedIntent(), { boundArgumentDigest: digest });
    expect(result).toEqual({
      ok: false,
      errorCode: 'caller_verification_required',
      details: { requiresCallerVerification: payload },
    });
  });

  it('RBAC denial returns rbac_denied and never reaches the gate', async () => {
    vi.mocked(checkToolPermission).mockResolvedValueOnce('Missing permission' as never);
    const result = await revalidateApprovedIntentForRelease(protectedIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'rbac_denied' });
    expect(requireCallerVerification).not.toHaveBeenCalled();
    expect(loadPinnedCallerBackend).not.toHaveBeenCalled();
  });

  it('a digest mismatch never reaches the gate', async () => {
    const result = await revalidateApprovedIntentForRelease(protectedIntent(), { boundArgumentDigest: 'f'.repeat(64) });
    expect(result).toMatchObject({ ok: false, errorCode: 'digest_mismatch' });
    expect(requireCallerVerification).not.toHaveBeenCalled();
  });

  it('a site-ceiling refusal never reaches the gate', async () => {
    vi.mocked(buildAuthContextForIntent).mockResolvedValueOnce({
      scope: 'organization', orgId: 'org-1', accessibleOrgIds: ['org-1'],
      user: { id: 'user-1' }, principal: { kind: 'user_session' }, allowedSiteIds: ['site-1'],
    } as never);
    const result = await revalidateApprovedIntentForRelease(protectedIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'site_ceiling' });
    expect(requireCallerVerification).not.toHaveBeenCalled();
  });

  it('an agent-originated intent refuses technician_mismatch without calling the gate', async () => {
    const result = await revalidateApprovedIntentForRelease(
      protectedIntent({
        requestedByUserId: null, requestingAgentRunId: 'run-1', originPrincipalKind: 'ai_agent', source: 'ai_agent',
      }),
      { boundArgumentDigest: digest },
    );
    expect(result).toEqual({
      ok: false,
      errorCode: 'caller_verification_required',
      details: { requiresCallerVerification: refusalPayload('technician_mismatch', { requiredTier: 2 }) },
    });
    expect(requireCallerVerification).not.toHaveBeenCalled();
  });

  it('a requester-less intent refuses technician_mismatch without calling the gate', async () => {
    const result = await revalidateApprovedIntentForRelease(
      protectedIntent({ requestedByUserId: null }),
      { boundArgumentDigest: digest },
    );
    expect(result).toEqual({
      ok: false,
      errorCode: 'caller_verification_required',
      details: { requiresCallerVerification: refusalPayload('technician_mismatch', { requiredTier: 2 }) },
    });
    expect(requireCallerVerification).not.toHaveBeenCalled();
  });

  it.each([
    ['no tenant', { targetEntraTenantId: null }],
    ['no oid', { targetEntraOid: null }],
    ['no connection ref', { targetConnectionRef: null }],
  ])('an unpinned intent (%s) refuses subject_unmatched without calling the gate', async (_label, over) => {
    const result = await revalidateApprovedIntentForRelease(protectedIntent(over), { boundArgumentDigest: digest });
    expect(result).toEqual({
      ok: false,
      errorCode: 'caller_verification_required',
      details: { requiresCallerVerification: refusalPayload('subject_unmatched', { requiredTier: 2 }) },
    });
    expect(requireCallerVerification).not.toHaveBeenCalled();
  });

  it('a pinned connection that is gone is connection_unavailable and does not consume', async () => {
    vi.mocked(loadPinnedCallerBackend).mockRejectedValueOnce(new CallerVerificationValidationError('connection_not_ready', 'gone'));
    const result = await revalidateApprovedIntentForRelease(protectedIntent(), { boundArgumentDigest: digest });
    expect(result).toEqual({ ok: false, errorCode: 'connection_unavailable', details: { reason: 'gone' } });
    expect(requireCallerVerification).not.toHaveBeenCalled();
  });

  it('an unexpected gate error is rethrown, not folded into a refusal', async () => {
    vi.mocked(requireCallerVerification).mockRejectedValueOnce(new Error('db down'));
    await expect(revalidateApprovedIntentForRelease(protectedIntent(), { boundArgumentDigest: digest })).rejects.toThrow('db down');
  });

  it('non-protected tools never call the gate or load a pinned connection', async () => {
    const plainArgs = { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' };
    const plainDigest = computeArgumentDigest(canonicalizeArguments(plainArgs));
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ actionName: 'manage_services', arguments: plainArgs, argumentDigest: plainDigest }),
      { boundArgumentDigest: plainDigest },
    );
    expect(result).toMatchObject({ ok: true });
    const other = await revalidateApprovedIntentForRelease(
      protectedIntent({ actionName: 'm365_revoke_sessions' }),
      { boundArgumentDigest: digest },
    );
    expect(other).toMatchObject({ ok: true });
    expect(requireCallerVerification).not.toHaveBeenCalled();
    expect(loadPinnedCallerBackend).not.toHaveBeenCalled();
  });
});

describe('revalidateApprovedIntentForRelease mcp_api origin branch (B-W04 #6158)', () => {
  const args = { deviceId: 'dev-1', command: 'whoami' };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const mcpIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    source: 'mcp_api',
    originPrincipalKind: 'api_key',
    originPrincipalId: 'key-1',
    actionName: 'execute_command',
    arguments: args,
    argumentDigest: digest,
    ...overrides,
  });

  it('rebuilds from the origin credential, never the user-owned context, then runs RBAC on it', async () => {
    const result = await revalidateApprovedIntentForRelease(mcpIntent(), { boundArgumentDigest: digest });
    expect(result.ok).toBe(true);
    expect(rebuildMcpOriginAuthContext).toHaveBeenCalledTimes(1);
    expect(checkMcpOriginReleaseAuthority).toHaveBeenCalledTimes(1);
    expect(buildAuthContextForIntent).not.toHaveBeenCalled();
    const rbacAuth = vi.mocked(checkToolPermission).mock.calls[0]?.[2] as { token: unknown; principal: unknown };
    expect(rbacAuth.token).toEqual({});
    expect(rbacAuth.principal).toEqual({ kind: 'api_key', apiKeyId: 'key-1' });
  });

  it('a rebuild failure terminalises with its specific errorCode', async () => {
    vi.mocked(rebuildMcpOriginAuthContext).mockResolvedValueOnce({ error: 'mcp_origin_revoked' });
    const result = await revalidateApprovedIntentForRelease(mcpIntent(), { boundArgumentDigest: digest });
    expect(result).toEqual({ ok: false, errorCode: 'mcp_origin_revoked' });
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('an authority failure terminalises with its errorCode before RBAC', async () => {
    vi.mocked(checkMcpOriginReleaseAuthority).mockReturnValueOnce({ ok: false, errorCode: 'mcp_intents_disabled' });
    const result = await revalidateApprovedIntentForRelease(mcpIntent(), { boundArgumentDigest: digest });
    expect(result).toEqual({ ok: false, errorCode: 'mcp_intents_disabled' });
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('a user-session mcp_api intent (agent graduation / AI operator) keeps the user-owned rebuild', async () => {
    await revalidateApprovedIntentForRelease(
      mcpIntent({ originPrincipalKind: 'user_session', originPrincipalId: null }),
      { boundArgumentDigest: digest },
    );
    expect(rebuildMcpOriginAuthContext).not.toHaveBeenCalled();
    expect(buildAuthContextForIntent).toHaveBeenCalledTimes(1);
  });
});

describe('revalidateApprovedIntentForRelease Wisp delegation ceiling (W04a)', () => {
  const SESSION = '55555555-5555-4555-8555-555555555555';
  const plainArgs = { deviceId: 'dev-1', action: 'restart', serviceName: 'spooler' };
  const plainDigest = computeArgumentDigest(canonicalizeArguments(plainArgs));
  const chatIntent = (overrides: Record<string, unknown> = {}) => intentFixture({
    actionName: 'manage_services', arguments: plainArgs, argumentDigest: plainDigest,
    aiOriginKind: 'ai_assistant', aiOriginSessionId: SESSION, ...overrides,
  });

  it('an intent with no chat-session origin never consults the Wisp ceiling', async () => {
    const result = await revalidateApprovedIntentForRelease(
      chatIntent({ aiOriginKind: null, aiOriginSessionId: null }),
      { boundArgumentDigest: plainDigest },
    );
    expect(result).toMatchObject({ ok: true });
    expect(checkWispCeilingForRelease).not.toHaveBeenCalled();
  });

  it('a chat-originated intent is checked with the rebuilt requester auth, and released under the auth the check returns', async () => {
    const narrowed = { narrowed: true } as never;
    vi.mocked(checkWispCeilingForRelease).mockResolvedValueOnce({ ok: true, auth: narrowed });
    const intent = chatIntent();
    const result = await revalidateApprovedIntentForRelease(intent, { boundArgumentDigest: plainDigest });
    expect(checkWispCeilingForRelease).toHaveBeenCalledTimes(1);
    expect(vi.mocked(checkWispCeilingForRelease).mock.calls[0]![0]).toBe(intent);
    expect(vi.mocked(checkWispCeilingForRelease).mock.calls[0]![1]).toMatchObject({ user: { id: 'user-1' }, orgId: 'org-1' });
    expect(result).toEqual({ ok: true, auth: narrowed });
  });

  it('a Wisp refusal is returned as-is and stops the release', async () => {
    vi.mocked(checkWispCeilingForRelease).mockResolvedValueOnce({
      ok: false, errorCode: 'wisp_grant_inactive', details: { wispRefusal: 'inactive' },
    });
    const result = await revalidateApprovedIntentForRelease(chatIntent(), { boundArgumentDigest: plainDigest });
    expect(result).toEqual({ ok: false, errorCode: 'wisp_grant_inactive', details: { wispRefusal: 'inactive' } });
  });

  it('runs only after every core check passed (an RBAC denial never reaches it)', async () => {
    vi.mocked(checkToolPermission).mockResolvedValueOnce('Missing permission' as never);
    const result = await revalidateApprovedIntentForRelease(chatIntent(), { boundArgumentDigest: plainDigest });
    expect(result).toMatchObject({ ok: false, errorCode: 'rbac_denied' });
    expect(checkWispCeilingForRelease).not.toHaveBeenCalled();
  });

  it('a Wisp refusal never spends a single-use caller verification', async () => {
    const args = { userIdentifier: 'victim@contoso.test', reason: 'r' };
    const digest = computeArgumentDigest(canonicalizeArguments(args));
    vi.mocked(checkWispCeilingForRelease).mockResolvedValueOnce({
      ok: false, errorCode: 'wisp_ceiling_refused', details: { wispRefusal: 'permission' },
    });
    const result = await revalidateApprovedIntentForRelease(
      chatIntent({
        actionName: 'm365_disable_user', arguments: args, argumentDigest: digest,
        targetEntraTenantId: '22222222-2222-4222-8222-222222222222',
        targetEntraOid: '33333333-3333-4333-8333-333333333333',
        targetConnectionRef: '44444444-4444-4444-8444-444444444444',
      }),
      { boundArgumentDigest: digest },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'wisp_ceiling_refused' });
    expect(requireCallerVerification).not.toHaveBeenCalled();
    expect(loadPinnedCallerBackend).not.toHaveBeenCalled();
  });
});

// Tool catalog W04 (#5219), plan Task A5: a flow-origin intent has no user
// RBAC behind it. Branch (c) rebuilds the run's flow principal
// (checkFlowReleaseAuthority) and branch (e) takes the STRUCTURAL flow branch:
// checkToolPermission — which denies every machine principal — is never asked.
const { checkFlowReleaseAuthorityMock } = vi.hoisted(() => ({ checkFlowReleaseAuthorityMock: vi.fn() }));
vi.mock('../flows/releaseAuthority', () => ({ checkFlowReleaseAuthority: checkFlowReleaseAuthorityMock }));

describe('revalidateApprovedIntentForRelease — flow-origin intents', () => {
  const RUN_ID = '77777777-7777-4777-8777-777777777777';
  const FLOW_ID = '66666666-6666-4666-8666-666666666666';
  const args = { scriptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', deviceIds: ['dev-1'] };
  const digest = computeArgumentDigest(canonicalizeArguments(args));
  const flowAuth = {
    principal: { kind: 'flow', flowId: FLOW_ID, runId: RUN_ID },
    aiOrigin: { kind: 'flow', flowRunId: RUN_ID },
    user: { id: FLOW_ID },
    token: null,
    orgId: 'org-1',
    accessibleOrgIds: ['org-1'],
  };
  function flowIntent(over: Record<string, unknown> = {}) {
    return intentFixture({
      requestedByUserId: null,
      requestingFlowRunId: RUN_ID,
      originPrincipalKind: 'flow',
      originPrincipalId: FLOW_ID,
      source: 'flow',
      actionName: 'run_script',
      arguments: args,
      argumentDigest: digest,
      approvalScope: 'supervised',
      ...over,
    });
  }

  beforeEach(() => {
    checkFlowReleaseAuthorityMock.mockReset();
    checkFlowReleaseAuthorityMock.mockResolvedValue({ ok: true, auth: flowAuth });
  });

  it('a flow intent takes the flow-authority branch and never calls checkToolPermission', async () => {
    const result = await revalidateApprovedIntentForRelease(flowIntent(), { boundArgumentDigest: digest });
    expect(result).toEqual({ ok: true, auth: flowAuth });
    expect(checkFlowReleaseAuthorityMock).toHaveBeenCalledTimes(1);
    expect(checkToolPermission).not.toHaveBeenCalled();
    expect(checkPermissionRequirements).not.toHaveBeenCalled();
    expect(buildAuthContextForIntent).not.toHaveBeenCalled();
    expect(checkAgentReleaseAuthority).not.toHaveBeenCalled();
  });

  it('a refused flow rebuild fails the release actor_invalid with the reason', async () => {
    checkFlowReleaseAuthorityMock.mockResolvedValue({ ok: false, code: 'ownership_mismatch' });
    const result = await revalidateApprovedIntentForRelease(flowIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'actor_invalid', details: { reason: 'ownership_mismatch' } });
    expect(checkToolPermission).not.toHaveBeenCalled();
  });

  it('a flow intent still needs its human approval row (digest-bound)', async () => {
    const result = await revalidateApprovedIntentForRelease(flowIntent(), null);
    expect(result).toEqual({ ok: false, errorCode: 'digest_mismatch' });
    expect(checkFlowReleaseAuthorityMock).not.toHaveBeenCalled();
  });

  it('a rebuild that is not this run\'s flow principal is refused (structural consistency)', async () => {
    checkFlowReleaseAuthorityMock.mockResolvedValue({
      ok: true, auth: { ...flowAuth, principal: { kind: 'flow', flowId: FLOW_ID, runId: '77777777-7777-4777-8777-000000000000' } },
    });
    const result = await revalidateApprovedIntentForRelease(flowIntent(), { boundArgumentDigest: digest });
    expect(result).toMatchObject({ ok: false, errorCode: 'actor_invalid' });
  });

  it('an external-tool flow step reloads its descriptor under the flow principal, with no external_tools RBAC check', async () => {
    const descriptor = { id: 'tool-1', qualifiedName: 'acme__restart' };
    vi.mocked(loadTenantToolBindingState).mockResolvedValueOnce({
      tool: { id: 'tool-1', enabled: true, removedAt: null, revision: 'rev-1', tier: 3 },
      source: { id: 'src-1', status: 'active' },
    } as never);
    vi.mocked(loadTenantToolForExecution).mockResolvedValueOnce({ descriptor } as never);
    const ext = { a: 1 };
    const extDigest = computeArgumentDigest(canonicalizeArguments(ext));
    const result = await revalidateApprovedIntentForRelease(
      flowIntent({ actionName: 'acme__restart', arguments: ext, argumentDigest: extDigest, toolSourceToolId: 'tool-1', toolRevision: 'rev-1' }),
      { boundArgumentDigest: extDigest },
    );
    expect(result).toEqual({ ok: true, auth: flowAuth, tenantTool: descriptor });
    expect(loadTenantToolForExecution).toHaveBeenCalledWith('tool-1', flowAuth);
    expect(checkPermissionRequirements).not.toHaveBeenCalled();
    expect(checkToolPermission).not.toHaveBeenCalled();
  });
});

// A release that takes the requester's partner axis (delete_tenant on every
// call) rebuilds the actor from an uncached permission read. The tool RBAC
// check that follows must see the same fresh grant, not a per-process cache
// entry that a lost cross-process invalidation left stale.
describe('revalidateApprovedIntentForRelease partner-axis RBAC reads fresh permissions', () => {
  it('refuses a delete_tenant intent whose grant is gone, even while a stale cached grant still allows it', async () => {
    const args = { tenant_id: 'partner-1', confirmation_phrase: 'delete tenant' };
    const digest = computeArgumentDigest(canonicalizeArguments(args));
    // Fresh state denies; the stale cache (outside the uncached scope) allows.
    vi.mocked(checkToolPermission).mockImplementationOnce(async () =>
      (uncachedScope.userId === 'user-1' ? 'Insufficient permissions: requires organizations.delete' : null) as never);
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ actionName: 'delete_tenant', arguments: args, argumentDigest: digest, decidedByUserId: 'approver-1' }),
      { boundArgumentDigest: digest },
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'rbac_denied' });
    expect(checkToolPermission).toHaveBeenCalledTimes(1);
  });

  it('keeps the cached read for a release that does not take the partner axis', async () => {
    const humanArgs = { to: ['a@example.com'], subject: 's', bodyText: 'b' };
    const humanDigest = computeArgumentDigest(canonicalizeArguments(humanArgs));
    let sawUncached = false;
    vi.mocked(checkToolPermission).mockImplementationOnce(async () => {
      sawUncached = uncachedScope.userId !== null;
      return null as never;
    });
    const result = await revalidateApprovedIntentForRelease(
      intentFixture({ arguments: humanArgs, argumentDigest: humanDigest }),
      { boundArgumentDigest: humanDigest },
    );
    expect(result.ok).toBe(true);
    expect(sawUncached).toBe(false);
  });
});
