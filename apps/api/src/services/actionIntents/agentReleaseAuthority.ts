import { eq } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import { devices } from '../../db/schema/devices';
import { tickets } from '../../db/schema/portal';
import type { ActionIntent } from '../../db/schema/actionIntents';
import { checkAgentGuardrails, requiredPermissionsForTool, type AgentGuardrailPolicy } from '../aiGuardrails';
import {
  assertToolCallWithinCeiling,
  CeilingViolationError,
  GrantInactiveError,
  resolveGrantCeiling,
  type GrantCeiling,
} from '../wisp/grantAuthority';
import { readAiKillState } from '../aiKillState';
import { captureException } from '../sentry';
import {
  AgentRunOwnershipError,
  buildAgentAuthContext,
} from '../aiAgents/agentAuthContext';
import { resolveEffectiveAgent, resolveEffectiveAgentSystem } from '../aiAgents/effectivePolicy';
import { resolveIntentTargetDevice, resolveIntentTargetTicket } from './intentTargetScope';

export type AgentReleaseAuthority =
  | { ok: true }
  | { ok: false; errorCode: string; details?: Record<string, unknown> };

/**
 * Release-time authority check for an AGENT-originated intent (wave 3b,
 * parent plan §1.3). The human decision has already been recorded; this is
 * the last gate before a real Tier-3 mutation executes, so it evaluates the
 * SAME structural gate twice:
 *
 *   1. against the run's immutable `policy_snapshot` — what authorized the
 *      proposal in the first place, and
 *   2. against the agent's CURRENT effective policy — what the operator
 *      believes now.
 *
 * Either verdict being 'deny' vetoes the release: a flipped kill switch
 * (`checkAgentGuardrails` reads BREEZE_AI_AGENTS_ENABLED itself), a disabled
 * agent, mode 'off', a narrowed allowlist or a newly protected resource all
 * stop an already-approved proposal. 'propose' PASSES here on purpose:
 * shadow mode means the agent may not execute unilaterally — a human
 * decision is exactly what release has.
 *
 * This path never consults user RBAC. `checkToolPermission` keeps denying
 * the ai_agent principal as its first statement; release BRANCHES AROUND it
 * into this structural check, it does not soften it.
 */
export async function checkAgentReleaseAuthority(
  intent: ActionIntent,
): Promise<AgentReleaseAuthority> {
  const runId = intent.requestingAgentRunId;
  if (!runId) {
    return {
      ok: false,
      errorCode: 'agent_run_invalid',
      details: { reason: 'intent is not agent-originated' },
    };
  }

  // runOutsideDbContext is load-bearing: a bare system wrapper inside an
  // ambient request/worker context is a passthrough (db/index.ts ~440), and
  // these reads must not depend on whatever org context the caller holds —
  // the release worker runs with NO ambient context, where contextless reads
  // are DENIED, not open.
  const loaded = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [run] = await db
        .select({
          id: aiAgentRuns.id,
          agentId: aiAgentRuns.agentId,
          orgId: aiAgentRuns.orgId,
          deviceId: aiAgentRuns.deviceId,
          policySnapshot: aiAgentRuns.policySnapshot,
          // See the check below, mirroring policyDecide.ts.
          modeAtStart: aiAgentRuns.modeAtStart,
          // Wisp W02 — the delegation grant pinned at admission.
          grantId: aiAgentRuns.grantId,
          grantRevisionId: aiAgentRuns.grantRevisionId,
          // #4176 W04 — a ticket_work run's card re-checks its ticket.
          profile: aiAgentRuns.profile,
          ticketId: aiAgentRuns.ticketId,
        })
        .from(aiAgentRuns)
        .where(eq(aiAgentRuns.id, runId))
        .limit(1);
      if (!run) return null;
      // The composite FK (requesting_agent_run_id, org_id) →
      // ai_agent_runs(id, org_id) guarantees the org match; assert both
      // anyway so a future schema change fails loud instead of executing
      // under the wrong lineage.
      if (run.orgId !== intent.orgId || run.agentId !== intent.originPrincipalId) return null;
      const [agent] = await db
        .select({
          id: aiAgents.id,
          orgId: aiAgents.orgId,
          partnerId: aiAgents.partnerId,
          name: aiAgents.name,
          kind: aiAgents.kind,
        })
        .from(aiAgents)
        .where(eq(aiAgents.id, run.agentId))
        .limit(1);
      if (!agent) return null;
      const [org] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, run.orgId))
        .limit(1);
      if (!org) return null;
      // P2-2 (#4189): the intent's TARGET device — its explicit scope when it
      // has one, the run's device otherwise. Never `run.deviceId` directly: a
      // scheduled sweep's run is device-less and pins each intent through
      // scope_device_id, and the guardrail re-runs below would deny every one
      // of them ("the run is not device-bound") on the run's null device.
      const target = resolveIntentTargetDevice(intent, run);
      if (target.kind === 'tombstone') return 'scope_lost' as const;
      // Re-resolve the device's CURRENT site — never the site the snapshot
      // was taken under. A device moved out of its site since approval makes
      // site-scoped input veto below.
      let deviceSiteId: string | null = null;
      if (target.kind === 'scope') {
        // Controller ruling (P2-2 A3): a scoped device must still exist AND
        // still belong to the intent's org. A device org-move that landed
        // through the DB-side cascade rather than the HTTP moveOrg route
        // leaves scope_device_id live — this is the backstop, and it fails
        // exactly like a tombstone.
        const [device] = await db
          .select({ orgId: devices.orgId, siteId: devices.siteId })
          .from(devices)
          .where(eq(devices.id, target.deviceId))
          .limit(1);
        if (!device || device.orgId !== intent.orgId) return 'scope_lost' as const;
        deviceSiteId = device.siteId ?? null;
      } else if (target.deviceId) {
        const [device] = await db
          .select({ siteId: devices.siteId })
          .from(devices)
          .where(eq(devices.id, target.deviceId))
          .limit(1);
        deviceSiteId = device?.siteId ?? null;
      }

      // P2-4 (#4191): the TICKET-scope mirror of the device resolution
      // above, needed so `checkAgentGuardrails`'s ticket-scope exemption to
      // the device-less-mutation deny (aiGuardrails.ts) actually fires at
      // RELEASE time — without this, a ticket-triage intent would pass
      // creation-time re-verification (intentService.ts already threads
      // `scope.ticketId` there) and then be denied here every time, since
      // `targetDeviceId` stays null for a device-less triage run. Same
      // fail-closed shape as the device branch: a tombstoned or no-longer-
      // valid scoped ticket is `scope_lost`, not silently ignored.
      const ticketTarget = resolveIntentTargetTicket(intent);
      let scopeTicketId: string | null = null;
      if (ticketTarget.kind === 'tombstone') return 'scope_lost' as const;
      if (ticketTarget.kind === 'scope') {
        const [ticket] = await db
          .select({ id: tickets.id, orgId: tickets.orgId, status: tickets.status, deletedAt: tickets.deletedAt })
          .from(tickets)
          .where(eq(tickets.id, ticketTarget.ticketId))
          .limit(1);
        // Missing, soft-deleted, moved to another org, or closed — mirrors
        // actorContext.ts's identical check for the release AuthContext.
        // 'resolved' is deliberately NOT excluded — resolution-note drafts
        // are the motivating case for proposing against an already-resolved
        // (not yet closed) ticket.
        if (!ticket || ticket.deletedAt !== null || ticket.orgId !== intent.orgId || ticket.status === 'closed') {
          return 'scope_lost' as const;
        }
        scopeTicketId = ticketTarget.ticketId;
      }

      return { run, agent, org, deviceSiteId, targetDeviceId: target.deviceId, scopeTicketId };
    }),
  );
  if (loaded === 'scope_lost') {
    // Terminal, like `agent_policy_denied` — jobs/intentReleaseWorker.ts CASes
    // `executing -> failed` on every errorCode except the pausable
    // `kill_switch_engaged`. A deleted or moved-away device is not coming
    // back; the agent re-proposes against a live device on a later sweep.
    return {
      ok: false,
      errorCode: 'agent_scope_lost',
      details: {
        reason: intent.scopeKind === 'ticket'
          ? 'the intent\'s scoped target ticket was tombstoned, deleted, closed, or moved to another org'
          : 'the intent\'s scoped target device was tombstoned, deleted, or moved to another org',
        runId,
        scopeDeviceId: intent.scopeDeviceId,
        scopeTicketId: intent.scopeTicketId,
      },
    };
  }
  if (!loaded) {
    return {
      ok: false,
      errorCode: 'agent_run_invalid',
      details: {
        reason: 'run is missing, belongs to another agent, or targets another org',
        runId,
      },
    };
  }
  const { run, agent, org, deviceSiteId, targetDeviceId, scopeTicketId } = loaded;

  // Reconstruct the agent's own AuthContext — assertRunOwnership inside
  // re-proves the org/partner lineage. Its canAccessOrg covers exactly the
  // run org, which is what resolveEffectiveAgent authorizes against.
  let agentAuth;
  try {
    agentAuth = buildAgentAuthContext(
      {
        id: agent.id,
        orgId: agent.orgId,
        partnerId: agent.partnerId,
        name: agent.name,
        kind: agent.kind,
      },
      // The intent's target device (scope-aware), not the run's own.
      { id: run.id, orgId: run.orgId, deviceId: targetDeviceId, deviceSiteId },
      { id: run.orgId, partnerId: org.partnerId },
    );
  } catch (error) {
    if (error instanceof AgentRunOwnershipError) {
      return {
        ok: false,
        errorCode: 'agent_run_invalid',
        details: { reason: error.message },
      };
    }
    throw error;
  }

  // Current effective policy for the run's org + the agent's kind. System
  // context for the same reason as above; the app-layer authorization is the
  // agentAuth's canAccessOrg, which resolveEffectiveAgent enforces itself.
  const resolved = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      resolveEffectiveAgent(agentAuth, intent.orgId, agent.kind),
    ),
  );
  if (!resolved) {
    return {
      ok: false,
      errorCode: 'agent_policy_denied',
      details: { reason: 'no effective agent' },
    };
  }
  if (resolved.agentId !== run.agentId) {
    // The baseline row for this org+kind is no longer the run's agent — the
    // approval no longer describes the identity that would execute.
    return {
      ok: false,
      errorCode: 'agent_identity_changed',
      details: { runAgentId: run.agentId, resolvedAgentId: resolved.agentId },
    };
  }

  // AI-run helpdesk loop W04 (#4176, spec §4.1, W00 C6) — a ticket_work card
  // releases only while its ticket still admits the run ON THE RUN'S DEVICE:
  // a relinked or unconfirmed device, a stage turned off, an agent turned off
  // or a closed ticket all stop an approved card. Terminal, like
  // agent_policy_denied (the release worker fails every code it does not
  // pause): a re-linked device or a disabled stage is a decision, not an
  // outage. The re-check passes the run id (capacity is not re-counted).
  // Lazy, so every other release keeps the ticket service off its import path.
  if (run.profile === 'ticket_work') {
    const lost = await ticketWorkAdmissionLost(run);
    if (lost) {
      return { ok: false, errorCode: 'ticket_work_admission_lost', details: { reason: lost, runId } };
    }
  }

  // Wisp W02 (Wisp design §4.3): a run admitted under a delegation grant
  // releases only inside the LIVE ceiling of the revision it was pinned to —
  // re-checked here, not trusted from admission, so a grantor who lost the
  // permission or the org since approval stops the effect (the run's org can
  // fall out of the ceiling between admission and release). Ahead of the
  // policy candidates loop: a ceiling violation wins over a snapshot deny.
  //   - grant_inactive (a pause of any reason, standing lost, Wisp off) is
  //     PAUSABLE like kill_switch_engaged: the intent goes back to `approved`,
  //     claimable by a later delivery, else expired by the lease reaper.
  //   - grant_ceiling_unavailable (the evaluator itself failed) is PAUSABLE
  //     too, and captured: an outage must not strand the claimed intent in
  //     `executing` until the stale reaper fails it as execution_lost.
  //   - grant_ended (revoked / expired / gone) and grant_ceiling_violation
  //     (outside the ceiling, or a corrupt pin) are TERMINAL.
  if (run.grantId) {
    const grantDetails = { grantId: run.grantId, grantRevisionId: run.grantRevisionId };
    if (!run.grantRevisionId) {
      return { ok: false, errorCode: 'grant_ceiling_violation', details: { ...grantDetails, code: 'inactive' } };
    }
    let ceiling: GrantCeiling;
    try {
      ceiling = await resolveGrantCeiling(run.grantId, run.grantRevisionId);
    } catch (error) {
      if (error instanceof GrantInactiveError) {
        if (error.kind === 'paused') {
          return { ok: false, errorCode: 'grant_inactive', details: { ...grantDetails, code: 'inactive' } };
        }
        if (error.kind === 'ended') {
          return { ok: false, errorCode: 'grant_ended', details: { ...grantDetails, code: 'inactive', status: error.status } };
        }
        captureException(error, undefined, { grantId: run.grantId, stage: 'release' });
        return { ok: false, errorCode: 'grant_ceiling_violation', details: { ...grantDetails, code: 'corrupt' } };
      }
      captureException(error, undefined, { grantId: run.grantId, stage: 'release' });
      return { ok: false, errorCode: 'grant_ceiling_unavailable', details: { ...grantDetails, code: 'unavailable' } };
    }
    try {
      // No resolvable human permission fails closed inside the helper.
      assertToolCallWithinCeiling(
        ceiling,
        { toolName: intent.actionName, orgId: intent.orgId, siteId: deviceSiteId },
        requiredPermissionsForTool(intent.actionName, intent.arguments as Record<string, unknown>),
      );
    } catch (error) {
      if (error instanceof CeilingViolationError) {
        return { ok: false, errorCode: 'grant_ceiling_violation', details: { ...grantDetails, code: error.code } };
      }
      throw error;
    }
    // #10428 W06 (Review Focus 3): an intent raised before the grantor
    // confirmed a standing instruction cannot release the action it now
    // denies (terminal). A check that cannot run pauses, like an evaluator
    // outage above, rather than stranding the claim.
    try {
      const { checkStandingInstructionsForRelease } = await import('../wisp/standingInstructionRelease');
      const standing = await checkStandingInstructionsForRelease(intent, ceiling);
      if (standing) return { ok: false, errorCode: standing.errorCode, details: { ...standing.details, ...grantDetails } };
    } catch (error) {
      captureException(error, undefined, { grantId: run.grantId, stage: 'release_standing_instructions' });
      return { ok: false, errorCode: 'grant_ceiling_unavailable', details: { ...grantDetails, code: 'unavailable' } };
    }
  }

  // Wave-5A review fix (#3827): refresh THIS lane's own kill-state read,
  // mirroring actRevalidation.ts's Step 2 refresh, immediately before the
  // guardrail re-run below — rather than relying solely on whatever run
  // admission or an act-mode dispatch last cached into the shared
  // module-level snapshot `checkAgentGuardrails` reads (`aiKillState.ts`'s
  // `getCachedAiKillStateSnapshot`). `readAiKillState()` is a *shared*,
  // TTL-cached read (`aiKillState.ts:112-114` returns `cachedSnapshot`
  // unconditionally within the 5s TTL, regardless of which lane populated
  // it) — this call does NOT isolate release from another lane's fail-closed
  // poisoning within that window; a bad read 1s ago from run-admission or an
  // act-mode dispatch still flows through here unchanged. What this call
  // buys instead: it bounds this read's own staleness to the 5s TTL (rather
  // than relying entirely on an upstream caller to have refreshed it), and
  // it warms the snapshot when release is the only active lane in the
  // process. Per-lane isolation would need a force-refresh parameter on
  // `readAiKillState()` that bypasses the TTL — not implemented here.
  const killState = await readAiKillState();

  // Wave 5 Part B (#3827): for a policy-decided intent, "not denied" is not
  // the bar release must clear — no human ever reviewed this call, so the
  // ONLY thing standing in for a decision is the operator's own
  // `supervisedActionKeys` opt-in, re-checked here exactly like Task 2's
  // `attemptPolicyDecision` re-checked it at decision time (mode === 'act'
  // AND the stored key still listed). `checkAgentGuardrails` returns
  // 'propose' — not 'deny' — for a POLICY_DECIDABLE_TIER3 key that isn't
  // also matched by the (disjoint) act-mode manifest, and 'propose' for a
  // mutating call under `mode: 'shadow'` too; both mean "record a proposal
  // for a human", which is meaningless with no human in the loop. Treating
  // either as an ok verdict here would let a downgrade to shadow, or an
  // operator opting a key back out, execute unattended anyway as long as
  // guardrails merely declined to hard-deny it.
  const isPolicyDecided = intent.decidedVia === 'policy';

  // The last release-time gate for a policy-decided
  // intent — no human ever reviewed this call, so it must be refused unless
  // the run itself was actually admitted in act mode. `run.modeAtStart` is
  // distinct from both `run.policySnapshot.effective.mode` and the current
  // live policy read below: an anomaly- or ticket-triggered run is admitted
  // with `modeAtStart: 'shadow'` even when the resolved policy's mode is
  // 'act' (runService.ts's forced-shadow downgrade), and the snapshot still
  // records that resolved 'act' mode unchanged. Mirrors the same check in
  // policyDecide.ts's `attemptPolicyDecision` (decide time) and
  // intentService.ts's `resolvePolicyDecisionState` (creation time) — this
  // is the third and final enforcement point, immediately before execution.
  if (isPolicyDecided && run.modeAtStart !== 'act') {
    return {
      ok: false,
      errorCode: 'policy_authorization_revoked',
      details: { policy: 'mode_at_start', modeAtStart: run.modeAtStart },
    };
  }

  const candidates = [
    { policy: 'snapshot' as const, effective: run.policySnapshot?.effective },
    { policy: 'current' as const, effective: resolved.effective },
  ];
  for (const { policy, effective } of candidates) {
    // deviceId/deviceSiteId come from the intent's RESOLVED TARGET (P2-2:
    // its device scope when set, the run row otherwise) and that device's
    // CURRENT site — never from tool input. A malformed snapshot fails
    // isAgentGuardrailPolicy inside checkAgentGuardrails and denies, which is
    // the fail-closed shape we want, hence the cast instead of a hand-rolled
    // validator (same shape as intentService's creation-time check).
    const verdict = checkAgentGuardrails(
      intent.actionName,
      intent.arguments as Record<string, unknown>,
      {
        enabled: effective?.enabled,
        mode: effective?.mode,
        toolAllowlist: effective?.toolAllowlist,
        protectedResources: effective?.protectedResources,
        deviceId: targetDeviceId ?? null,
        deviceSiteId,
        // P2-4 (#4191): the ticket-scope exemption to the device-less-
        // mutation deny — see AgentGuardrailPolicy.scope's doc comment.
        ...(scopeTicketId ? { scope: { ticketId: scopeTicketId } } : {}),
      } as AgentGuardrailPolicy,
    );
    if (verdict.disposition === 'deny') {
      // `killState.killed` (this lane's own fresh read, just above) is the
      // ONLY thing that can make `checkAgentGuardrails` deny at its kill-state
      // step — that step runs before the enabled/mode/allowlist checks below
      // it, so whenever it's true every candidate denies for that reason.
      // Distinct, NON-terminal error code: jobs/intentReleaseWorker.ts
      // branches this away from `failIntent`, CASing the intent back to
      // `approved` instead of `failed` — a transient DB outage on this read
      // or a real kill-switch flip must PAUSE an already-human-approved
      // intent, never permanently destroy it. Every other structural denial
      // here (narrowed allowlist, disabled agent, mode off, site drift, the
      // env-flag kill switch, …) stays 'agent_policy_denied' and IS terminal.
      if (killState.killed) {
        return {
          ok: false,
          errorCode: 'kill_switch_engaged',
          details: { policy, epoch: killState.epoch, reason: verdict.reason ?? 'denied' },
        };
      }
      return {
        ok: false,
        errorCode: 'agent_policy_denied',
        details: { policy, reason: verdict.reason ?? 'denied' },
      };
    }

    if (isPolicyDecided) {
      const authorizedKeys = effective?.actAssets?.supervisedActionKeys ?? [];
      const keyStillAuthorized = effective?.mode === 'act'
        && !!intent.policyAuthorizationKey
        && authorizedKeys.includes(intent.policyAuthorizationKey);
      if (!keyStillAuthorized) {
        // Terminal, like `agent_policy_denied` (never the kill-derived,
        // pausable code) — a revoked opt-in is a real, durable decision
        // change, not a transient blip. `revalidateApprovedIntentForRelease`
        // uses this SAME errorCode for its own registry/provenance/flag
        // checks (see revalidateRelease.ts) so every "the authorization
        // behind this decision no longer holds" failure reads as one thing.
        return {
          ok: false,
          errorCode: 'policy_authorization_revoked',
          details: { policy, key: intent.policyAuthorizationKey, mode: effective?.mode },
        };
      }
    }
  }

  // Review fix: kill-epoch sanity. `intent.policyKillEpoch` is the epoch
  // `runAuthorizeTransaction` stamped into the intent, atomically, at
  // authorization time (policyDecide.ts) — the plan's architecture line
  // calls this check out by name ("kill-epoch sanity") specifically because
  // `killState.killed` alone is NOT enough: an operator can hit the
  // emergency kill (epoch N -> N+1) and then CLEAR it (epoch N+1 -> N+2)
  // before this unattended release is delivered, and `killState.killed`
  // would read false throughout. Comparing the epoch instead of the flag
  // means ANY kill-and-clear cycle since authorization revokes it, exactly
  // as the durable epoch — rather than a boolean — is supposed to.
  // Deliberately placed AFTER the candidates loop above, not alongside the
  // `killState.killed` read: a genuinely LIVE kill must still surface as
  // `kill_switch_engaged` (pausable) via that loop, never get preempted by
  // this terminal epoch check — an epoch bump caused by the kill itself
  // would otherwise race this comparison and misreport a live pause as a
  // stale, non-recoverable revocation. This only fires once every candidate
  // has already cleared cleanly. Terminal, not kill-derived-pausable: the
  // agent re-proposes fresh on its next run rather than sitting `approved`
  // waiting for an epoch that will never come back down.
  if (isPolicyDecided && killState.epoch !== intent.policyKillEpoch) {
    return {
      ok: false,
      errorCode: 'policy_authorization_revoked',
      details: {
        reason: 'kill epoch advanced since authorization',
        authorizedEpoch: intent.policyKillEpoch,
        currentEpoch: killState.epoch,
      },
    };
  }

  return { ok: true };
}

/**
 * #12956 W03b (plan D5 step 4): why an unattended Wisp restart is withdrawn
 * when one of the existing release checks refuses it.
 */
export type WispUnattendedReleaseRefusal =
  | 'release:digest' | 'release:tier' | 'release:registry'
  | 'release:guardrail' | 'release:permission' | 'release:other';

export type WispUnattendedReleaseCheck =
  | { ok: true }
  | { ok: false; reason: WispUnattendedReleaseRefusal; errorCode: string; details?: Record<string, unknown> };

/**
 * #12956 W03b (plan D5 step 4, recon 6a fallback): the agent-authority half
 * of release for an unattended Wisp restart, run on the CALLER's held system
 * transaction (the claim's transaction), never on a context of its own.
 *
 * It is `checkAgentReleaseAuthority` with three differences and no others:
 *  - every read (run, agent, org, device, effective policy, grant ceiling,
 *    standing instructions) joins the ambient system transaction, one
 *    statement each, so it sees what the claim's locks protect;
 *  - the guardrail checks get the kill row the claim locked (`killRow`), not
 *    the process-wide cached snapshot;
 *  - the three policy-decide refusals that cannot hold for a Wisp row (the
 *    run admitted in `act` mode, the key listed in `supervisedActionKeys`, the
 *    stored kill epoch against the cached one) are replaced by the consent the
 *    eligibility function returned on the same transaction, which proved the
 *    grant revision, the promotion, the run state and the locked kill epoch.
 *
 * The grantor no longer holding the tool's permission (outside the grant
 * ceiling) is `release:permission`; a guardrail deny on the snapshot or the
 * current policy is `release:guardrail`; any other refusal is `release:other`.
 */
export async function checkWispUnattendedReleaseAuthority(
  intent: ActionIntent,
  consent: { runId: string; agentId: string; deviceId: string; grantId: string; grantRevisionId: string },
  killRow: { killed: boolean; epoch: number | string | bigint },
): Promise<WispUnattendedReleaseCheck> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error("checkWispUnattendedReleaseAuthority must run on the claim's held system transaction");
  }
  const other = (errorCode: string, details?: Record<string, unknown>): WispUnattendedReleaseCheck =>
    ({ ok: false, reason: 'release:other', errorCode, ...(details ? { details } : {}) });

  const runId = intent.requestingAgentRunId;
  if (!runId || runId !== consent.runId) return other('agent_run_invalid', { reason: 'run does not match the consent' });
  const [run] = await db
    .select({
      id: aiAgentRuns.id,
      agentId: aiAgentRuns.agentId,
      orgId: aiAgentRuns.orgId,
      policySnapshot: aiAgentRuns.policySnapshot,
      grantId: aiAgentRuns.grantId,
      grantRevisionId: aiAgentRuns.grantRevisionId,
    })
    .from(aiAgentRuns)
    .where(eq(aiAgentRuns.id, runId))
    .limit(1);
  if (!run || run.orgId !== intent.orgId || run.agentId !== intent.originPrincipalId || run.agentId !== consent.agentId) {
    return other('agent_run_invalid', { reason: 'run is missing, belongs to another agent, or targets another org' });
  }
  if (run.grantId !== consent.grantId || run.grantRevisionId !== consent.grantRevisionId) {
    return other('agent_run_invalid', { reason: 'the run grant is not the consent grant' });
  }
  const [agent] = await db
    .select({ id: aiAgents.id, orgId: aiAgents.orgId, partnerId: aiAgents.partnerId, name: aiAgents.name, kind: aiAgents.kind })
    .from(aiAgents)
    .where(eq(aiAgents.id, run.agentId))
    .limit(1);
  if (!agent) return other('agent_run_invalid', { reason: 'agent is missing' });
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, run.orgId))
    .limit(1);
  if (!org) return other('agent_run_invalid', { reason: 'org is missing' });
  const target = resolveIntentTargetDevice(intent, null);
  if (target.kind !== 'scope' || target.deviceId !== consent.deviceId) {
    return other('agent_scope_lost', { reason: 'the scoped device is not the consent device' });
  }
  const [device] = await db
    .select({ orgId: devices.orgId, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, target.deviceId))
    .limit(1);
  if (!device || device.orgId !== intent.orgId) return other('agent_scope_lost', { reason: 'device missing or moved' });
  const deviceSiteId = device.siteId ?? null;

  // Re-proves the org/partner lineage, as the generic path does.
  try {
    buildAgentAuthContext(
      { id: agent.id, orgId: agent.orgId, partnerId: agent.partnerId, name: agent.name, kind: agent.kind },
      { id: run.id, orgId: run.orgId, deviceId: target.deviceId, deviceSiteId },
      { id: run.orgId, partnerId: org.partnerId },
    );
  } catch (error) {
    if (error instanceof AgentRunOwnershipError) return other('agent_run_invalid', { reason: error.message });
    throw error;
  }

  // Joins the held system context (no second connection, no cache).
  const resolved = await resolveEffectiveAgentSystem(intent.orgId, agent.kind);
  if (!resolved) return other('agent_policy_denied', { reason: 'no effective agent' });
  if (resolved.agentId !== run.agentId) {
    return other('agent_identity_changed', { runAgentId: run.agentId, resolvedAgentId: resolved.agentId });
  }

  // The grantor's live ceiling: the tool's permission for the grantor.
  const grantDetails = { grantId: consent.grantId, grantRevisionId: consent.grantRevisionId };
  let ceiling: GrantCeiling;
  try {
    // Expiry by the database clock, as the eligibility function judged it (C11).
    ceiling = await resolveGrantCeiling(consent.grantId, consent.grantRevisionId, { databaseTime: true });
  } catch (error) {
    if (error instanceof GrantInactiveError) return other(error.kind === 'ended' ? 'grant_ended' : 'grant_inactive', grantDetails);
    throw error;
  }
  try {
    assertToolCallWithinCeiling(
      ceiling,
      { toolName: intent.actionName, orgId: intent.orgId, siteId: deviceSiteId },
      requiredPermissionsForTool(intent.actionName, intent.arguments as Record<string, unknown>),
    );
  } catch (error) {
    if (error instanceof CeilingViolationError) {
      return { ok: false, reason: 'release:permission', errorCode: 'grant_ceiling_violation', details: { ...grantDetails, code: error.code } };
    }
    throw error;
  }
  const { checkStandingInstructionsForRelease } = await import('../wisp/standingInstructionRelease');
  const standing = await checkStandingInstructionsForRelease(intent, ceiling);
  if (standing) return other(standing.errorCode, grantDetails);

  const candidates = [
    { policy: 'snapshot' as const, effective: run.policySnapshot?.effective },
    { policy: 'current' as const, effective: resolved.effective },
  ];
  for (const { policy, effective } of candidates) {
    const verdict = checkAgentGuardrails(
      intent.actionName,
      intent.arguments as Record<string, unknown>,
      {
        enabled: effective?.enabled,
        mode: effective?.mode,
        toolAllowlist: effective?.toolAllowlist,
        protectedResources: effective?.protectedResources,
        deviceId: target.deviceId,
        deviceSiteId,
      } as AgentGuardrailPolicy,
      undefined,
      { killState: killRow },
    );
    if (verdict.disposition === 'deny') {
      return {
        ok: false,
        reason: 'release:guardrail',
        errorCode: killRow.killed ? 'kill_switch_engaged' : 'agent_policy_denied',
        details: { policy, reason: verdict.reason ?? 'denied' },
      };
    }
  }
  return { ok: true };
}

/**
 * #4176 W04 — why a ticket_work run's ticket no longer admits it, or null.
 * A deleted ticket throws 404 from admission without a failed query, so it is
 * caught here (no savepoint needed) as `ticket_not_found`.
 */
async function ticketWorkAdmissionLost(run: { id: string; orgId: string; ticketId: string | null; deviceId: string | null }): Promise<string | null> {
  if (!run.ticketId || !run.deviceId) return 'not_ticket_bound';
  const { resolveTicketWorkAdmission } = await import('../aiAgents/ticketWorkAdmission');
  const { TicketServiceError } = await import('../ticketService');
  let admission;
  try {
    admission = await resolveTicketWorkAdmission({ orgId: run.orgId, ticketId: run.ticketId, runId: run.id });
  } catch (err) {
    if (err instanceof TicketServiceError && err.status === 404) return 'ticket_not_found';
    throw err;
  }
  if (!admission.admit) return admission.reason;
  if (admission.deviceId !== run.deviceId) return 'device_changed';
  return null;
}
