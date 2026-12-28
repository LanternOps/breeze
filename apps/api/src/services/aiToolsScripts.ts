/**
 * AI Script & Command Execution Tools
 *
 * Tools for executing commands, running scripts, managing processes,
 * scheduled tasks, registry operations, and browsing the script library.
 *
 * - execute_command (Tier 3): Execute a system command on a device
 * - run_script (Tier 3): Execute a script on one or more devices
 * - manage_services (Tier 3): List, start, stop, or restart system services
 * - list_scripts (Tier 1): Search and filter scripts in the org library
 * - get_script_details (Tier 1): Get script metadata with optional content/versions/stats
 * - list_script_templates (Tier 1): Browse available script templates
 * - get_script_execution_history (Tier 1): Get past execution results for a script
 * - get_script_execution (Tier 1): Get a single execution by ID (status + output)
 * - search_script_library (Tier 1): Search scripts and templates together
 * - manage_processes (Tier 2 list, Tier 3 kill): List or kill running processes on a device
 * - manage_scheduled_tasks (Tier 2 list, Tier 3 run/enable/disable): List, run, enable or disable scheduled tasks
 * - registry_operations (Tier 1): Read or modify Windows registry keys/values
 */

import { LIST_SERVICES_COMMAND, serviceListForAi } from './aiServiceList';
import { pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  actionIntents,
  devices,
  organizations,
  scripts,
  scriptVersions,
  scriptTemplates,
  scriptExecutions,
  executionStatusEnum,
} from '../db/schema';
import { eq, and, desc, gte, sql, ilike, inArray, isNull, or, SQL } from 'drizzle-orm';
import { isCancelledBeforeDelivery, riskWithinMcpUnattendedCeiling, type ScriptApprovalMethod } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { escapeLike } from '../utils/sql';
import type { AiTool } from './aiTools';
// Type-only: the runtime import stays dynamic inside the handler.
import type { CancelOutcome } from './scriptCancellation';
import type { ToolExecutionContext, VerifiedRunScript } from './toolExecutionContext';
import { aiDispatchScriptToDevice, aiExecuteCommand } from './aiDispatch';
import { deliverDeferredDispatch } from './scriptDeferredDelivery';
import { approvalMethodForRelease, assertProposalRunnable, consumeProposalForUnattendedMcpRun, lockMcpUnattendedLane, lockMcpUnattendedProposalCeiling, mcpUnattendedProposalRefusal, type McpUnattendedRefusal, proposalDispatchSnapshot, transitionProposal } from './scriptProposals';
import { aiScriptAuthoringEnabled } from '../config/env';
import { executeScriptSchema, AI_RUN_CONTEXT_JSON_SCHEMA_PROPERTIES } from './scriptRunRequest';
import { callerMayChooseRunAs, choosesAnotherRunAs, RUN_AS_CHOICE_CODE, RUN_AS_CHOICE_MESSAGE } from './scriptRunAsAuthority';
import { loadTenantVariableScope } from './tenantVariableResolution';
import { captureException } from './sentry';
import { scriptNeedsVariableScope } from './sourcedParameters';
import { deviceScopeCondition, siteScopeCondition } from './aiToolsSiteScope';
import { shrinkToJsonBudget } from './aiToolOutput';
import { sha256Content } from './scriptVersions';
import { isAgentConfigPath, isDeniedRegistryTarget } from '../routes/systemTools/sensitiveTargets';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { inToolDbPhase } from './aiToolDbContext';
import { aiPathRefusal, PATH_BLOCKED_MESSAGE } from './aiPathRestriction';
import { findProfilePathInScript } from './aiScriptProfilePathScan';
import { resolveDevicePolicyForGate } from './aiDevicePathPolicy';
import { executeCommandDispatchPayload, wispServiceDispatchName, wispServiceNameRule } from './wisp/serviceNames';

// Fix 4b: headroom under MAX_TOOL_RESULT_CHARS (8000) for the rest of the
// get_script_execution envelope once stdout/stderr are counted at their
// JSON-escaped cost, not their raw char count.
const STDOUT_JSON_BUDGET_CHARS = 6_000;
const STDERR_JSON_BUDGET_CHARS = 2_000;

type AiToolTier = 1 | 2 | 3 | 4;

// ============================================
// Cached dynamic import for commandQueue
// ============================================

let _commandQueue: typeof import('./commandQueue') | null = null;
async function getCommandQueue() {
  if (!_commandQueue) _commandQueue = await import('./commandQueue');
  return _commandQueue;
}

// ============================================
// Shared helpers
// ============================================

// Known registry hive tokens the agent accepts (internal/remote/tools/registry_windows.go
// resolveRegistryRoot), long forms first so a long-form prefix isn't mistaken
// for a truncated short form.
const REGISTRY_HIVE_PREFIXES = [
  'HKEY_LOCAL_MACHINE', 'HKEY_CURRENT_USER', 'HKEY_CLASSES_ROOT', 'HKEY_USERS', 'HKEY_CURRENT_CONFIG',
  'HKLM', 'HKCU', 'HKCR', 'HKU', 'HKCC',
];

/**
 * Split a `registry_operations` tool `keyPath` (e.g.
 * "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion") into the {hive, path}
 * shape the agent's registry handlers actually read. Defaults to hive "HKLM"
 * when the path carries no recognized hive prefix, mirroring the agent's own
 * `GetPayloadString(payload, "hive", "HKLM")` default.
 */
export function splitRegistryKeyPath(keyPath: string): { hive: string; path: string } {
  const upper = keyPath.toUpperCase();
  for (const prefix of REGISTRY_HIVE_PREFIXES) {
    if (upper === prefix || upper.startsWith(`${prefix}\\`) || upper.startsWith(`${prefix}:`)) {
      const rest = keyPath.slice(prefix.length).replace(/^[\\:]+/, '');
      return { hive: prefix, path: rest };
    }
  }
  return { hive: 'HKLM', path: keyPath };
}

async function verifyDeviceAccess(
  deviceId: string,
  auth: AuthContext,
  requireOnline = false
): Promise<{ device: typeof devices.$inferSelect } | { error: string }> {
  if (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(deviceId)) {
    return { error: 'Device not found or access denied' };
  }
  const conditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
  const orgCond = auth.orgCondition(devices.orgId);
  if (orgCond) conditions.push(orgCond);
  const [device] = await db.select().from(devices).where(and(...conditions)).limit(1);
  if (!device) return { error: 'Device not found or access denied' };
  // Site axis: deny devices outside the caller's site allowlist (no-op when unrestricted).
  if (auth.canAccessSite && !auth.canAccessSite(device.siteId)) {
    return { error: 'Device not found or access denied' };
  }
  if (requireOnline && device.status !== 'online')
    return {
      error: `Device ${device.hostname} is not online (status: ${device.status}). This tool needs a live connection; to run when the device reconnects use the Run Script / deployment tools instead.`,
    };
  return { device };
}

/**
 * A partner-wide script (org_id NULL) owned by the caller's own partner: the
 * same predicate as the scripts table's partner-wide SELECT branch, so the
 * read tools show exactly the partner-wide rows run_script can execute and
 * never another partner's. `breeze_current_partner_id()` is the session's own
 * partner (empty, so no match, for a context without one).
 */
function ownPartnerWideScript(): SQL {
  return and(isNull(scripts.orgId), sql`${scripts.partnerId} = public.breeze_current_partner_id()`)!;
}

/**
 * The `run_script` script lookup, unchanged from the pre-#3409-PR4c-1 inline
 * version — extracted only so the handler can choose between it and a verified
 * release's already-resolved row without nesting the query in a conditional.
 */
async function queryRunScriptRow(
  scriptId: string,
  auth: AuthContext,
): Promise<typeof scripts.$inferSelect | undefined> {
  const scriptConditions: SQL[] = [eq(scripts.id, scriptId), isNull(scripts.deletedAt)];
  // Partner-wide scripts have org_id NULL; the plain orgCondition would
  // exclude them even though RLS makes them visible to this session.
  // Defense-in-depth stays: org-owned scripts must satisfy orgCondition,
  // org-less rows pass here and are constrained per-device below.
  const orgCond = auth.orgCondition(scripts.orgId);
  if (orgCond) scriptConditions.push(or(isNull(scripts.orgId), orgCond)!);

  const [script] = await db
    .select()
    .from(scripts)
    .where(and(...scriptConditions))
    .limit(1);
  return script;
}

/**
 * The verified release material for THIS call, or `undefined` — in which case
 * `run_script` behaves exactly as it always has (direct chat, MCP and the
 * script builder never supply a context).
 *
 * The pinned row's id is re-checked against the requested `scriptId` because
 * the context and the arguments arrive on different channels: the release
 * paths compute both from the same `action_intents.arguments`, so a
 * disagreement can only mean a plumbing bug, and executing SOMEONE ELSE'S
 * verified script would be the worst possible response to one. Falling back to
 * the ordinary query keeps the call correct; the log + Sentry capture keep the
 * bug from being invisible (a silent fallback would look exactly like the
 * feature never shipping).
 */
function verifiedRunScriptFor(
  context: ToolExecutionContext | undefined,
  scriptIdArg: unknown,
): VerifiedRunScript | undefined {
  const verified = context?.verifiedRunScript;
  if (!verified) return undefined;
  if (verified.scriptRow.id !== scriptIdArg) {
    const message =
      '[aiToolsScripts] run_script verified snapshot does not match the requested scriptId; re-querying';
    console.error(message, { requested: scriptIdArg, verified: verified.scriptRow.id });
    captureException(new Error(message));
    return undefined;
  }
  return verified;
}

/**
 * Whether `auth` may run a script row that a RELEASE path resolved under a
 * SYSTEM DB context (#3409 PR4c-1 fix round 1).
 *
 * The query this replaces was protected TWICE, and skipping it drops BOTH
 * layers, so both have to be re-expressed here:
 *
 *  1. APP LAYER — `or(isNull(orgId), auth.orgCondition(orgId))`.
 *     `canAccessOrg` and `orgCondition` are built by the same
 *     `buildOrgAccessClosures` from the same `accessibleOrgIds`
 *     (middleware/auth.ts), so the check below is that filter exactly:
 *     unrestricted for `accessibleOrgIds === null`, membership otherwise, and
 *     an org-less row passes (it is constrained per-device by the partner
 *     guard in the handler).
 *
 *  2. RLS — the query ran inside the CALLER's context
 *     (`withAuthDbAccessContext` on the durable worker, `withDbAccessContext`
 *     inline), so Postgres filtered it too. The pinned row is read
 *     system-scoped, so that layer is simply gone. The `scripts` SELECT policy
 *     (migration `2026-06-13-catalog-partner-read-branch.sql`) is:
 *
 *       breeze_has_org_access(org_id)
 *       OR breeze_has_partner_access(partner_id)
 *       OR is_system                       -- the COLUMN, not a session flag
 *       OR (org_id IS NULL AND partner_id = breeze_current_partner_id())
 *
 *     Every row that policy hides is already refused by layer 1 or by the
 *     per-device partner guard — EXCEPT ONE SHAPE:
 *     `(org_id NULL, partner_id NULL, is_system false)`. That orphan is
 *     representable today (`resolveScriptCreateScope`'s system-scope branch
 *     yields `{orgId: null, partnerId: null}` and `insertScriptRow` DEFAULTS
 *     `is_system` to false on that branch unless the caller explicitly
 *     requests it; there is no XOR CHECK on `scripts`), it is
 *     invisible to every non-system caller, and it would sail straight past
 *     layer 1 (org id is null) and past the partner guard (partner id is
 *     null). It is refused below.
 *
 * THE NULL CHECK IS NOT REDUNDANT — deleting it re-opens exactly the RLS
 * clause the system-scoped read skipped. It is also deliberately
 * unconditional: `breeze_has_org_access(NULL)` is TRUE for a system-scope
 * SESSION, so this is marginally stricter than RLS for a system-scope token
 * (the membership-less caller the handler's own comment warns about) — the
 * orphan shape is a data bug, and refusing to execute one through an approved
 * intent is the right direction to be wrong in.
 */
function callerMayUseVerifiedScript(
  script: typeof scripts.$inferSelect,
  auth: AuthContext,
): boolean {
  if (script.orgId !== null) return auth.canAccessOrg(script.orgId);
  return script.partnerId !== null || script.isSystem;
}

/**
 * #8600 (device-group targets W03): a `run_script { groupId }` call runs only
 * as the release of an approved action intent, and executes that intent's
 * FROZEN arguments. `createActionIntent` resolved the group to concrete
 * `deviceIds` before the approval was requested, so the approved set is the
 * executed set. The handler NEVER resolves a group: membership that moved
 * after approval must not reach the run.
 *
 * Why the row and not the raw input: the inline chat release executes with the
 * model's own tool input (`makeToolHandler` hands `executeTool` the same args
 * the preToolUse gate saw), which still says `groupId`. The durable release
 * worker already passes the row's `arguments`, which carry no `groupId` and
 * never reach this branch.
 *
 * Read under a system context like the other release-time reads; the caller's
 * own authority is re-checked (`canAccessOrg` here, and per device by
 * `verifyDeviceAccess` in the dispatch loops below).
 */
async function loadFrozenGroupTargetArguments(
  input: Record<string, unknown>,
  auth: AuthContext,
  actionIntentId: string | undefined,
): Promise<{ ok: true; args: Record<string, unknown> } | { ok: false; reason: string }> {
  // One message back to the model for every mismatch (it can act on none of
  // them differently); the specific cause is logged for the operator, since a
  // refusal here on a genuine release would mean a release-path bug.
  const refused = (reason: string, cause?: string) => {
    if (cause) {
      console.warn('[aiToolsScripts] run_script group release refused', { actionIntentId: actionIntentId ?? null, cause });
    }
    return { ok: false as const, reason };
  };
  if (!actionIntentId) {
    return refused('a device-group run must be approved first; it executes only as the release of its approved action');
  }
  const [row] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({
      id: actionIntents.id,
      orgId: actionIntents.orgId,
      actionName: actionIntents.actionName,
      status: actionIntents.status,
      arguments: actionIntents.arguments,
    })
    .from(actionIntents)
    .where(eq(actionIntents.id, actionIntentId))
    .limit(1)));
  const mismatch = 'the approved action does not match this call';
  if (!row) return refused(mismatch, 'intent_missing');
  if (row.actionName !== 'run_script') return refused(mismatch, 'intent_other_tool');
  if (row.status !== 'executing') return refused(mismatch, `intent_status_${row.status}`);
  if (!auth.canAccessOrg(row.orgId)) return refused(mismatch, 'intent_org_inaccessible');
  const args = row.arguments && typeof row.arguments === 'object' ? row.arguments as Record<string, unknown> : null;
  if (!args || args.groupId !== undefined) return refused(mismatch, 'intent_args_not_frozen');
  const deviceIds = args.deviceIds;
  if (!Array.isArray(deviceIds) || deviceIds.length === 0 || !deviceIds.every((id) => typeof id === 'string')) {
    return refused(mismatch, 'intent_args_no_device_ids');
  }
  if ((args.scriptId ?? null) !== (input.scriptId ?? null) || (args.proposalId ?? null) !== (input.proposalId ?? null)) {
    return refused(mismatch, 'intent_script_mismatch');
  }
  return { ok: true, args };
}

/**
 * The run_script handler, at module scope so the proposal branch is directly
 * testable through `__testOnly.runScriptHandler`. Registered below.
 */
/** The run_script error for a refused unattended MCP proposal run. */
const mcpUnattendedRefusalError = (refusal: McpUnattendedRefusal): string =>
  `proposal_not_runnable: ${refusal === 'mcp_ceiling' ? 'mcp_unattended_ceiling' : `mcp_unattended_${refusal}`}`;

/** Carries a refused dispatch out of its transaction so the unattended claim rolls back. */
class UnattendedClaimRollback extends Error {
  constructor(readonly result: unknown) {
    super('unattended claim rolled back: dispatch created no command');
  }
}

const runScriptHandler: AiTool['handler'] = async (input, auth, context) => {
  // ---- #8600: device-group target — execute the approved, frozen list -------
  if (input.groupId !== undefined && input.groupId !== null) {
    const frozen = await loadFrozenGroupTargetArguments(input, auth, context?.actionIntentId);
    if (!frozen.ok) {
      return JSON.stringify({ error: `group_target_not_released: ${frozen.reason}` });
    }
    input = frozen.args;
  }

  // ---- AI script authoring (spec §4.2): run_script { proposalId } ----------
  if (typeof input.proposalId === 'string') {
    if (!aiScriptAuthoringEnabled()) {
      return JSON.stringify({ error: 'feature_disabled: AI script authoring is not enabled on this deployment' });
    }
    const proposalId = input.proposalId;
    // One dispatch per device: a repeated id never runs the proposal twice.
    const proposalDeviceIds = [...new Set(input.deviceIds as string[])];
    // #7918 — run_script is self-managed (no per-call transaction), so every
    // read below opens its own short caller-scoped context and the device wait
    // holds none. See `inToolDbPhase`.
    const runnable = await inToolDbPhase(auth, () => assertProposalRunnable(auth, {
      proposalId,
      deviceIds: proposalDeviceIds,
      runAs: input.runAs as string | undefined,
      timeoutSeconds: input.timeoutSeconds as number | undefined,
      parameters: input.parameters,
      // A post-approval release carries the intent that claimed the proposal
      // at creation; without it every approved proposal would read as
      // `consumed` by itself.
      releasingIntentId: context?.actionIntentId,
    }));
    // Never a silent fallback to scriptId (spec §4.2): running something
    // other than the reviewed artifact is the failure this design exists to
    // prevent, so a refusal is always surfaced as a tool error.
    if (!runnable.ok) {
      return JSON.stringify({ error: `proposal_not_runnable: ${runnable.reason}`, proposalId: input.proposalId });
    }
    const snapshot = proposalDispatchSnapshot(runnable.proposal, proposalDeviceIds);
    // AI data policy (spec 2026-10-15 §2, best effort): an AI-authored
    // proposal whose content names a user-profile path is refused unless the
    // org of every target device that passes verifyDeviceAccess allows
    // any_with_approval (a device that fails it is never dispatched below; none
    // verified resolves as unresolved and refuses). Resolved with the
    // executeTool gate's own resolver, so an unestablished partner refuses here
    // too. Library scripts (scriptId) are human-authored
    // and exempt; proposals take no parameters (runnable.ts), so the content
    // is all there is to scan. Literal spellings only: a constructed path is
    // not caught, and `off` does not make arbitrary scripts document-proof.
    const profileHit = findProfilePathInScript(typeof runnable.proposal.content === 'string' ? runnable.proposal.content : '');
    if (profileHit) {
      const policy = await inToolDbPhase(auth, async () => {
        const verified: Array<{ orgId: string }> = [];
        for (const deviceId of proposalDeviceIds) {
          const access = await verifyDeviceAccess(deviceId, auth);
          if ('device' in access) verified.push(access.device);
        }
        return resolveDevicePolicyForGate(verified);
      });
      if (policy.deviceFileReadLevel !== 'any_with_approval') {
        const level = policy.deviceFileReadLevel;
        const source = policy.source.deviceFileReadLevel;
        return JSON.stringify({
          error: `This script proposal reads a user profile path (${profileHit}), which the AI data policy refuses (level: ${level}, set by: ${source}). Rewrite the script without it${level === 'no_user_profiles' ? ', or ask an administrator for a diagnostic access grant and read the file with diagnostic_read_file' : ''}.`,
          condition: 'policy_denied',
          policy: { level, source },
          proposalId: input.proposalId,
        });
      }
    }
    // #5645 — spec §4.1 `approval_method` is DERIVED from the releasing
    // intent's decision record (§4.6), which both release paths put on the
    // context next to `actionIntentId`. Resolved once per call, never per
    // device, and never a constant: a call that carries no release decision
    // has nothing to attribute the run to, so the row records null rather
    // than a guess (the W06 "unattended runs" metric and the audit row read
    // this column).
    let approvalMethod: ScriptApprovalMethod | null = context?.releaseDecision
      ? approvalMethodForRelease(context.releaseDecision)
      : null;
    // An unattended MCP run (routes/mcpServer.ts) has no intent to consume the
    // proposal, so it claims it, once, with its execution-ledger id. A lost
    // claim is the same `consumed` refusal an intent release gets.
    // The route admitted this run against the partner's ceiling; an operator
    // may have lowered it since. It is re-read here for an early refusal, then
    // again under a share lock inside each device's command-creating
    // transaction. The claim is taken in that same transaction with the first
    // command, so a lowered ceiling neither creates a command nor burns the
    // proposal. The guarantee is about CREATION: a command created before the
    // lowering committed is still delivered (after its transaction commits,
    // #7103), exactly as an already-approved intent's command would be.
    const unattendedRun = approvalMethod === null ? context?.unattendedMcpProposalRun : undefined;
    const proposalRisk = runnable.proposal.riskTier;
    let unattendedClaimed = false;
    if (unattendedRun) {
      const refusal = await mcpUnattendedProposalRefusal(proposalId, runnable.proposal.orgId, proposalDeviceIds);
      if (refusal) {
        return JSON.stringify({ error: mcpUnattendedRefusalError(refusal), proposalId: input.proposalId });
      }
      approvalMethod = 'unattended_mcp_principal';
    }
    if (approvalMethod === null) {
      // Unreachable while run_script stays Tier 3 (every proposal run IS an
      // intent release, and both release paths attach the record). Reaching
      // it means that invariant broke — reported, not just logged, because
      // the row this leaves behind is exactly the audit gap #5645 closed.
      console.warn('[aiToolsScripts] run_script proposal dispatch without a release decision — approval_method left null', {
        proposalId: input.proposalId, actionIntentId: context?.actionIntentId ?? null,
      });
      captureException(new Error('run_script proposal dispatch without a release decision'), undefined, {
        area: 'script_proposal_release_decision_missing',
      });
    }
    const proposalResults: Record<string, unknown> = {};
    let markedExecuted = false;
    // Same cap and same wait as the library path below — a proposal is not a
    // reason to relax either.
    for (const deviceId of proposalDeviceIds.slice(0, 10)) {
      try {
        // Inside the per-device try (like the library path): each check now
        // takes its own short connection, and a throw for one device must not
        // lose the results of devices this call already dispatched.
        const access = await inToolDbPhase(auth, () => verifyDeviceAccess(deviceId, auth, true));
        if ('error' in access) { proposalResults[deviceId] = { error: access.error }; continue; }
        // A proposal runs only in its own org: a target device that has moved
        // to another org since the review is refused, never sent the content.
        if (access.device.orgId !== runnable.proposal.orgId) {
          proposalResults[deviceId] = { error: 'Device not found or access denied' };
          continue;
        }
        // `claimedHere` reports a claim taken in THIS transaction; the flag that
        // skips later claims is set only once the transaction has committed.
        let claimedHere = false;
        let created: 'ceiling' | 'consumed' | { lane: McpUnattendedRefusal } | Awaited<ReturnType<typeof aiDispatchScriptToDevice>>;
        try {
          created = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
          if (unattendedRun) {
            if (!(proposalRisk && riskWithinMcpUnattendedCeiling(
              proposalRisk, await lockMcpUnattendedProposalCeiling(runnable.proposal.orgId),
            ))) {
              return 'ceiling' as const;
            }
            // The whole gate again (lane policy, proposal, review, ceiling,
            // circuit, hourly cap) under the lane's advisory lock, in the
            // transaction that claims the proposal: a tightening committed since
            // the early check refuses here, and concurrent unattended runs and
            // lane admissions for the org serialize on the lock.
            const laneRefusal = await lockMcpUnattendedLane(proposalId, runnable.proposal.orgId, proposalDeviceIds);
            if (laneRefusal) return { lane: laneRefusal } as const;
            if (!unattendedClaimed) {
              if (!(await consumeProposalForUnattendedMcpRun(db, proposalId, unattendedRun.claimId))) {
                return 'consumed' as const;
              }
              claimedHere = true;
            }
          }
          const result = await aiDispatchScriptToDevice(auth, 'run_script', {
            device: access.device,
            source: { kind: 'proposal', proposal: runnable.proposal, snapshot },
            triggerType: 'manual',
            triggeredBy: auth.user.id,
            createdBy: auth.user.id,
            runAs: runnable.proposal.runAs,
            timeoutSeconds: runnable.proposal.timeoutSeconds,
            offlinePolicy: { kind: 'reject' },
            provenance: {
              approvedBy: auth.user.id,
              approvalMethod,
              reviewRiskTier: runnable.proposal.riskTier,
            },
            // #7103 — the send waits for the system context above to commit.
            deferDelivery: true,
          });
          // A refusal that created no command must not consume the proposal:
          // roll the claim back with the rest of this transaction.
          if (claimedHere && !result.ok) throw new UnattendedClaimRollback(result);
          return result;
          }));
        } catch (err) {
          if (!(err instanceof UnattendedClaimRollback)) throw err;
          claimedHere = false;
          created = err.result as Awaited<ReturnType<typeof aiDispatchScriptToDevice>>;
        }
        if (claimedHere) unattendedClaimed = true;
        if (created === 'ceiling') {
          proposalResults[deviceId] = { error: mcpUnattendedRefusalError('mcp_ceiling') };
          continue;
        }
        if (typeof created === 'object' && 'lane' in created) {
          proposalResults[deviceId] = { error: mcpUnattendedRefusalError(created.lane) };
          continue;
        }
        if (created === 'consumed') {
          // Another run claimed the proposal first: nothing more may run.
          return JSON.stringify({ error: 'proposal_not_runnable: consumed', proposalId: input.proposalId });
        }
        const dispatch = await deliverDeferredDispatch(created, { deviceId, tool: 'run_script' });
        if (!dispatch.ok) { proposalResults[deviceId] = { error: dispatch.error }; continue; }
        if (!markedExecuted) {
          // W03 (#5612): the proposal has now produced a real execution.
          // `executed` is the precondition for verification (spec §4.9) and,
          // through `verified`, for promotion (§4.8). CAS from
          // reviewed|approved, once per call, so a second device in the same
          // call or a retried dispatch cannot rewind a later status.
          markedExecuted = true;
          await runOutsideDbContext(() => withSystemDbAccessContext(() =>
            db.transaction((tx) =>
              transitionProposal(tx, runnable.proposal.id, ['reviewed', 'approved'], 'executed', {}),
            )));
        }
        const { waitForCommandResult } = await getCommandQueue();
        const cmd = await runOutsideDbContext(() => waitForCommandResult(dispatch.commandId, 60000));
        proposalResults[deviceId] = {
          ...((cmd.result as unknown as Record<string, unknown> | undefined)
            ?? { status: 'failed', error: 'Command did not complete' }),
          commandId: cmd.id,
          executionId: dispatch.executionId,
          runAs: dispatch.runAs,
        };
      } catch (err) {
        console.error('[aiToolsScripts] run_script proposal dispatch failed', { deviceId, error: err });
        captureException(err);
        proposalResults[deviceId] = { error: err instanceof Error ? err.message : 'Execution failed' };
      }
    }
    return JSON.stringify({ results: proposalResults, proposalId: input.proposalId });
  }

  // ---- library script path (unchanged) --------------------------------------
  const { waitForCommandResult } = await getCommandQueue();
  const deviceIds = input.deviceIds as string[];
  const results: Record<string, unknown> = {};

  // run_script is Tier 3 and always requires approval
  // (`requiresApproval: true`, see the module docstring) — the ONLY way an
  // `ai_agent` principal ever reaches this branch (no `proposalId`, so not
  // the reviewed-proposal path above) is act mode's manifest-matched
  // unattended dispatch (`aiGuardrails.ts`'s `disposition: 'act'`): every
  // other Tier-3 outcome for this principal either denies, or records a
  // proposal that a human reviews before execution. The manifest
  // (`actManifest.ts`) pins only `{scriptId, deviceIds}` — it never carries
  // `runAs` or `targetSessionId`, so a model-chosen value for either here
  // has no human review and no revalidation behind it at all. Ignore both
  // for this principal; dispatch falls back to the SAVED script's own
  // `runAs` (its `targetSessionId`, unset, already defaults to none).
  // A flow run (W04 #5219) is the same unattended case: the saved script's
  // own run context wins over a caller-supplied runAs / targetSessionId.
  const isUnattendedAgentDispatch = isAutomationPrincipal(auth);

  // #4888 — an assistant-chosen run context clears the SAME gate a human
  // one does. Not a copy of the rules, the actual object the HTTP route
  // validates with (`POST /scripts/:id/execute`), so the enum ('elevated'
  // excluded — that stays a property of the saved script) and both
  // cross-field rules ("targetSessionId requires runAs=user", "…and
  // exactly one device") can never drift between the two callers.
  //
  // `parameters` is deliberately NOT re-parsed here: the AI path has never
  // validated them against `scriptParametersSchema` and tightening that is
  // a separate behaviour change with its own blast radius. The field being
  // optional in the schema is what lets this validate the run context
  // alone. Nothing about the privilege decision depends on it.
  const runContext = executeScriptSchema.safeParse({
    deviceIds,
    runAs: input.runAs,
    targetSessionId: input.targetSessionId,
  });
  if (!runContext.success) {
    return JSON.stringify({
      error: runContext.error.issues[0]?.message ?? 'Invalid run context',
    });
  }

  // #3409 PR4c-1 — a release path may have ALREADY read this script row and
  // resolved its tenant variables, in order to recompute the approval's
  // pinned effect digest. Reading them again here would reopen the exact
  // check/use window the digest exists to close: the digest proves the
  // target was unchanged as of THAT read, and a second read proves nothing.
  const verified = verifiedRunScriptFor(context, input.scriptId);

  // AUTHORIZATION, NOT CACHING. The skipped query was filtered by BOTH its
  // app-layer org condition AND by RLS (it ran in the caller's own DB
  // context); the pinned row is read system-scoped, so both layers are
  // re-expressed in `callerMayUseVerifiedScript`. The digest verifies
  // CONTENT IDENTITY; it says nothing about this caller's authority.
  if (verified && !callerMayUseVerifiedScript(verified.scriptRow, auth)) {
    return JSON.stringify({ error: 'Script not found or has no content' });
  }

  // Resolve script content upfront so the agent receives the full payload
  const script = verified
    ? verified.scriptRow
    : await inToolDbPhase(auth, () => queryRunScriptRow(input.scriptId as string, auth));

  if (!script || !script.content) {
    return JSON.stringify({ error: 'Script not found or has no content' });
  }

  // Asked again on the row that runs: `checkToolPermission` read it earlier,
  // and does not judge sessions that carry no role of their own.
  if (!isUnattendedAgentDispatch
    && choosesAnotherRunAs(runContext.data.runAs, script.runAs)
    && !(await callerMayChooseRunAs(auth))) {
    return JSON.stringify({ error: RUN_AS_CHOICE_MESSAGE, code: RUN_AS_CHOICE_CODE });
  }

  // Optional content pin. Hashed from THIS row, the one whose content is
  // dispatched below, so a library edit between the caller's
  // get_script_details and this call can never run unverified code.
  if (typeof input.expectedContentSha256 === 'string'
    && sha256Content(script.content) !== input.expectedContentSha256) {
    return JSON.stringify({ error: 'script_content_mismatch' });
  }

  // This guard is NOT here because the intent-release worker runs under a
  // system context — it doesn't. jobs/intentReleaseWorker.ts executes this
  // tool inside `withAuthDbAccessContext(auth, ...)`, which is RLS-scoped
  // to the reconstructed approver identity, same as a live request. The
  // real reason this app-layer check is load-bearing: a membership-less
  // user is issued a system-SCOPE token (see
  // middleware/auth.ts — payload.scope === 'system'), under which
  // `auth.orgCondition(...)` returns `undefined` and RLS is effectively
  // off for that session. For that caller, this org-equality check plus
  // the device-org→partner lookup below are the ONLY defenses stopping a
  // partner-wide script from running on a device outside the script's
  // partner. Do not delete this thinking RLS already covers it.
  const scriptPartnerId = script.partnerId ?? null;

  for (const deviceId of deviceIds.slice(0, 10)) { // Limit to 10 devices
    try {
      // Verify access
      const access = await inToolDbPhase(auth, () => verifyDeviceAccess(deviceId, auth));
      if ('error' in access) {
        results[deviceId] = { error: access.error };
        continue;
      }

      // Identity hardening for the verified path (#3409 PR4c-1 fix round
      // 1). `verifiedRunScriptFor` re-checks the pinned scriptId; this is
      // the same check on the OTHER argument. The snapshot's
      // `deviceOrgIds` is built from every id in `args.deviceIds`, and
      // this loop dispatches a subset of that same array, so the device's
      // org is always a member when the context and the arguments came
      // from the same intent. If it is not, the pinned SCOPE may not cover
      // this device's org — dispatch would resolve its tenant variables
      // against a scope that was never loaded for it and quietly render
      // "no value set". Fail this device closed rather than dispatch on
      // unverified material; log + capture so the plumbing bug is visible.
      if (verified && !verified.snapshot.deviceOrgIds.includes(access.device.orgId)) {
        const message =
          '[aiToolsScripts] run_script verified snapshot does not cover the dispatched device org';
        console.error(message, { deviceId, deviceOrgId: access.device.orgId });
        captureException(new Error(message));
        results[deviceId] = { error: 'Device not found or access denied' };
        continue;
      }

      // Org-equality invariant (mirrors scriptExecution.ts / playbooks.ts):
      // a system/org-less script (orgId === null) is universally runnable,
      // but a non-null script org MUST match the target device's org. For a
      // multi-org caller, orgCondition resolves an org-A script and
      // verifyDeviceAccess admits an org-B device — both pass canAccessOrg —
      // so without this an org-A script's content lands on an org-B device.
      // Treat a mismatch like an inaccessible device.
      if (script.orgId !== null && script.orgId !== access.device.orgId) {
        results[deviceId] = { error: 'Device not found or access denied' };
        continue;
      }

      if (scriptPartnerId !== null) {
        const [deviceOrg] = await inToolDbPhase(auth, () => db
          .select({ partnerId: organizations.partnerId })
          .from(organizations)
          .where(eq(organizations.id, access.device.orgId))
          .limit(1));
        if (!deviceOrg || deviceOrg.partnerId !== scriptPartnerId) {
          results[deviceId] = { error: 'Device not found or access denied' };
          continue;
        }
      }

      // Escape any ambient held transaction before dispatch + poll (#3409 C1).
      //
      // run_script is self-managed (#7918): the SDK wrapper, the MCP route
      // and the intent-release worker open NO per-call transaction for it,
      // and everything above this point (the script select,
      // verifyDeviceAccess, the partner-org lookup) ran in its own short
      // caller-scoped context via `inToolDbPhase`. A caller that still
      // wraps the call in `withDbAccessContext` (see db/index.ts for what
      // "held" means: a real `baseDb.transaction()` that doesn't commit
      // until the callback returns) is joined instead, and then it — not
      // this handler — owns the connection it pins for the wait below.
      // Dispatch must never run inside such a transaction: if the
      // device_commands INSERT stayed inside it, the row would be
      // invisible to the agent-WS handler that processes the result on a
      // *different* connection — its `UPDATE device_commands
      // ... WHERE id = commandId` would match 0 rows, and
      // waitForCommandResult would burn the full 60s timeout per device
      // while holding a pooled connection the entire time.
      //
      // `executeCommand` (services/commandQueue.ts) hit exactly this and
      // fixed it with a two-phase runOutsideDbContext escape — read its
      // docstring there before changing this. Mirror that shape, not one
      // long-lived transaction spanning the whole poll:
      //
      //   Phase 1 (write): runOutsideDbContext + withSystemDbAccessContext
      //   wrap ONLY dispatchScriptToDevice, so its script_executions /
      //   device_commands inserts run inside a real (non-contextless)
      //   transaction that commits the instant dispatch returns. System
      //   scope is safe here because ownership was already validated
      //   above under RLS (device access + org-equality + partner guard)
      //   — same justification as the automation worker path, which runs
      //   this identical dispatch core under system context for the
      //   whole run (jobs/automationWorker.ts). The insert must NOT run
      //   contextless (bare runOutsideDbContext with no
      //   withSystemDbAccessContext) — that would just trade the 0-row
      //   trap for the contextless-write guard (#1375).
      //
      //   Phase 2 (poll): waitForCommandResult runs OUTSIDE any held
      //   transaction — still escaped via runOutsideDbContext, but NOT
      //   nested inside withSystemDbAccessContext — so each poll
      //   iteration is a plain, quickly-released pool read, exactly like
      //   executeCommand's own poll loop. Nesting the poll inside the
      //   same withSystemDbAccessContext call as dispatch would reproduce
      //   the identical 0-row bug under a different (system-scoped)
      //   transaction: the INSERT wouldn't commit until the 60s wait
      //   finished either.
      // Task 4 (#3409 PR2): the variable-scope preload joins this SAME
      // escape rather than getting its own — it must run inside the
      // identical system-context transaction as dispatchScriptToDevice
      // (see the long comment above for why a bare/contextless read
      // would reproduce the 0-row trap this escape exists to avoid). One
      // device per iteration here (max 10, capped above), so one org per
      // preload — there is no wider fan-out to batch it against.
      const created = await runOutsideDbContext(() =>
        withSystemDbAccessContext(async () => {
          // #3409 PR3 P1: gated on `scriptNeedsVariableScope`, not
          // content tokens alone — a `tenantVariable`-bound parameter
          // lives in `scripts.parameters`, and a content-only gate would
          // hand dispatch an empty scope for it.
          //
          // #3409 PR4c-1: with a verified release, the scope is the one
          // the digest's variable references were pinned from — reusing
          // it is the point of the whole exercise. It was loaded through
          // the SAME gate over the SAME row, for every device org in the
          // call, so it is a superset of what this per-device load would
          // have produced (and equally empty when the script needs none).
          const variableScope = verified
            ? verified.scope
            : await loadTenantVariableScope(
                scriptNeedsVariableScope(script) ? [access.device.orgId] : []
              );
          return aiDispatchScriptToDevice(auth, 'run_script', {
            device: access.device,
            source: { kind: 'saved', script },
            parameters: (input.parameters as Record<string, unknown>) ?? {},
            triggerType: 'manual',
            triggeredBy: auth.user.id,
            createdBy: auth.user.id,
            // #4888 — undefined when the assistant did not choose one, in
            // which case dispatch falls back to `script.runAs` exactly as
            // it always did. Undefined UNCONDITIONALLY for an unattended
            // act-mode dispatch — see the comment above.
            runAs: isUnattendedAgentDispatch ? undefined : runContext.data.runAs,
            targetSessionId: isUnattendedAgentDispatch ? undefined : runContext.data.targetSessionId,
            // #5128 W4 — the AI run_script tool answers synchronously and
            // has no way to surface a later result, so it keeps the hard
            // offline rejection the `requireOnline` alias used to give it.
            // W5 softens the error TEXT, not the behaviour.
            offlinePolicy: { kind: 'reject' },
            variableScope,
            // #7103 — Phase 1 only CREATES the rows. The send happens below,
            // after this system context has committed, so the agent's result
            // can never race an invisible device_commands row.
            deferDelivery: true,
          });
        })
      );
      const dispatch = await deliverDeferredDispatch(created, { deviceId, tool: 'run_script' });
      if (!dispatch.ok) {
        if (dispatch.code === 'maintenance_suppressed') {
          // #4919 — NOT an error. A maintenance window is the operator's
          // deliberate "not now", and reporting it as a failure is how an
          // assistant ends up retrying, escalating, or telling the user
          // the script broke. `status: 'suppressed'` keeps it out of the
          // error shape every other branch here uses; the message carries
          // the distinction between an open window and a window we could
          // not evaluate (fail-closed), so the assistant can say which.
          results[deviceId] = {
            status: 'suppressed',
            suppressedBy: 'maintenance_window',
            message: dispatch.error,
          };
          continue;
        }
        results[deviceId] = { error: dispatch.error };
        continue;
      }
      // Project the polled row instead of returning it whole: the row
      // carries `payload` (full script content + parameters), which must
      // never reach the model context or persisted chat history — this
      // repo already redacts that via sanitizeCommandPayloadForAudit /
      // sanitizeCommandForHistory (services/commandAudit.ts) for the
      // audit/history paths, and the AI path must not bypass that
      // convention. Mirrors executeCommand's own return shape
      // (services/commandQueue.ts) so callers reading top-level
      // .stdout/.exitCode keep working, plus the new executionId.
      const cmd = await runOutsideDbContext(() => waitForCommandResult(dispatch.commandId, 60000));
      results[deviceId] = {
        ...(cmd.result as unknown as Record<string, unknown> ?? { status: 'failed', error: 'Command did not complete' }),
        commandId: cmd.id,
        executionId: dispatch.executionId,
        // #4888 — the RESOLVED context, echoed from dispatch rather than
        // recomputed here, so the assistant can tell "ran as SYSTEM
        // because I asked" from "ran as SYSTEM because that is the
        // script's default" and reason about a user-context failure
        // instead of retrying blind (the #4882 debugging shape).
        runAs: dispatch.runAs,
        ...(dispatch.targetSessionId != null ? { targetSessionId: dispatch.targetSessionId } : {}),
      };
    } catch (err) {
      // A thrown error here is indistinguishable from "device unsupported"
      // once caught below unless it's surfaced — a genuine DB/infra fault
      // during dispatch must not silently masquerade as graceful
      // per-device degradation.
      console.error('[aiToolsScripts] run_script dispatch failed', { deviceId, error: err });
      captureException(err);
      results[deviceId] = { error: err instanceof Error ? err.message : 'Execution failed' };
    }
  }

  return JSON.stringify({ results });
};

export function registerScriptTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // execute_command - Tier 3 (requires approval)
  // ============================================

  registerTool({
    tier: 3,
    domain: 'scripts',
    searchHint: 'device system commands, process and service control, files and event log diagnostics',
    alwaysLoad: true,
    deviceArgs: ['deviceId'],
    definition: {
      name: 'execute_command',
      description: "Run a system command on a device. list_processes/list_services/file_list/event_logs_list, and in chat event_logs_query on System/Setup without query, run without approval (audited). Others, incl. file_read, need approval. list_processes cpuPercent is per-core (100%=1 core).",
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          commandType: {
            type: 'string',
            enum: [
              'list_processes', 'kill_process',
              'list_services', 'start_service', 'stop_service', 'restart_service',
              'file_list', 'file_read',
              'event_logs_list', 'event_logs_query'
            ],
            description: 'The type of command to execute. Before kill_process, restate the evidence tying that PID to the problem, each claim labelled verified or inferred.'
          },
          payload: {
            type: 'object',
            description: 'Command-specific parameters — see level/logName for event_logs_query, name for service control, pid (required) for kill_process, path for file ops.',
            properties: {
              level: { type: ['string', 'number'], description: 'event_logs_query: severity — critical, error, warning, information (or "info"), verbose, or level number 1-5.' },
            },
          }
        },
        required: ['deviceId', 'commandType']
      }
    },
    handler: async (input, auth, context) => {
      const deviceId = input.deviceId as string;
      const commandType = input.commandType as string;

      // #7906: a chat call the gate auto-executed as read-only carries the
      // payload it was classified on. Dispatch exactly that — never the raw
      // input payload — and refuse a pin that does not match the command.
      const pinned = context?.pinnedEventLogsQuery;
      if (pinned && commandType !== 'event_logs_query') {
        return JSON.stringify({ error: 'A pinned event_logs_query payload cannot dispatch another commandType' });
      }

      // Verify device access
      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) return JSON.stringify({ error: access.error });
      const { device } = access;

      // The tool description tells the model to send { serviceName } for the
      // three service commands — the same key manage_services' own input
      // schema takes — but the agent only reads payload["name"]
      // (agent/internal/remote/tools/services.go), so a model-issued
      // serviceName call silently no-oped on the device while the approval
      // headline still confidently named the service. Accept either key;
      // `name` wins if a caller somehow sends both. One function folds it here
      // and in the Wisp effect identity (#12956), so the two spellings of a
      // call are one effect.
      const payload: Record<string, unknown> = executeCommandDispatchPayload(
        commandType,
        pinned ? { ...pinned.payload } : { ...((input.payload as Record<string, unknown>) ?? {}) },
      );

      // file_list / file_read through execute_command used to skip BOTH the
      // default AI path restriction (file_operations applies it in its schema)
      // and the agent-config deny. Apply the same rules here, so the only
      // route past the restriction is an approved diagnostic access grant.
      // A diagnostic authorization can never be supplied by a caller either:
      // it is minted by the server at delivery for diag_file_* only.
      if (commandType === 'file_list' || commandType === 'file_read') {
        const path = typeof payload.path === 'string' ? payload.path : '';
        if (path.includes('\0') || path.split(/[\\/]/).includes('..')) {
          return JSON.stringify({ error: 'Invalid path' });
        }
        if (isAgentConfigPath(path)) {
          return JSON.stringify({ error: 'Access to this path is not permitted', condition: 'policy_denied' });
        }
        // Same check as the tool schema (aiPathRefusal), repeated here for
        // callers that reach the handler directly. A restricted location gets
        // the pointer to the approval flow; any other refusal (relative, UNC,
        // short-name or stream spellings, empty) is returned as is.
        const refusal = aiPathRefusal(path);
        if (refusal === PATH_BLOCKED_MESSAGE) {
          return JSON.stringify({
            error:
              'Access to this path is blocked by the default AI path restriction. For read-only troubleshooting, ask an administrator to approve it with request_diagnostic_access, then use diagnostic_list_directory / diagnostic_read_file.',
            condition: 'policy_denied',
          });
        }
        if (refusal) return JSON.stringify({ error: refusal, condition: 'policy_denied' });
      }
      delete payload.diagnosticAuthorization;

      // Import and use executeCommand from commandQueue
      const result = await aiExecuteCommand(auth, 'execute_command', deviceId, commandType, payload, {
        userId: auth.user.id,
        timeoutMs: 30000
      });

      return JSON.stringify(commandType === LIST_SERVICES_COMMAND ? serviceListForAi(result) : result);
    }
  });

  // ============================================
  // run_script - Tier 3 (requires approval)
  // ============================================

  registerTool({
    tier: 3,
    domain: 'scripts',
    searchHint: 'script execution on devices from saved library scripts or reviewed proposals',
    deviceArgs: ['deviceIds'],
    // Waits up to 60 s PER DEVICE for the agent's result. Under the default
    // per-call transaction that pinned a pooled connection idle-in-transaction
    // for the whole run, and production Postgres killed it after one minute
    // while the script went on to complete (#7918). The handler opens its own
    // short contexts instead; see `AiTool.selfManagedDbContext`.
    selfManagedDbContext: true,
    definition: {
      name: 'run_script',
      description: "Run a saved scriptId or reviewed proposalId (from propose_script) on deviceIds or one groupId, max 10 devices; give one of each pair. A pending proposalId returns proposal_review_pending: poll get_script_proposal, then retry. Maintenance-window deferral is not failure. Needs approval.",
      input_schema: {
        type: 'object' as const,
        properties: {
          scriptId: { type: 'string', description: 'UUID of an existing library script to run' },
          proposalId: { type: 'string', description: 'UUID of a REVIEWED AI-authored proposal from propose_script; mutually exclusive with scriptId. If pending, poll get_script_proposal until done, then retry.' },
          deviceIds: { type: 'array', items: { type: 'string' }, description: 'Device UUIDs to run on (max 10). Give exactly one of deviceIds or groupId.' },
          groupId: { type: 'string', description: 'Saved device group UUID to run on instead of deviceIds. Its members are frozen when approval is requested and that list runs; refused above 10 devices.' },
          parameters: { type: 'object', description: 'Script parameters (library scripts only)' },
          expectedContentSha256: { type: 'string', description: 'Optional: contentSha256 from get_script_details. If the script changed, nothing runs and it returns error script_content_mismatch.' },
          // #4888 — see services/scriptRunRequest.ts. Shared with the three
          // other declarations of this tool's input shape so the model can
          // express a run context on every surface, not just some of them.
          ...AI_RUN_CONTEXT_JSON_SCHEMA_PROPERTIES
        },
        // Exactly one of deviceIds / groupId; toolInputSchemas.run_script
        // enforces it, so neither is listed as required here (#8600).
        required: []
      }
    },
    handler: runScriptHandler,
  });

  // ============================================
  // cancel_script_execution - Tier 3 (requires approval)
  // ============================================

  registerTool({
    tier: 3,
    domain: 'scripts',
    searchHint: 'running script cancellation, stop an execution on a device',
    // The device is derived from the execution, not supplied — so there is no
    // device-id property for the central `enforceDeviceArgs` gate to check.
    // The handler therefore gates inline. It uses the shared
    // `verifyDeviceAccess` helper (org + site on the DEVICE row), which is
    // STRICTER than `get_script_execution`'s hand-rolled site-only check on
    // the read side: this is a write, so the device's own org is re-checked
    // rather than inferred from the execution.
    deviceArgs: [],
    definition: {
      name: 'cancel_script_execution',
      description: 'Stop a running script execution on a device. Cancellation is a de-escalation: it never starts work. The execution moves to "cancelling" and only reports "cancelled" once the device proves the process stopped — re-read it with get_script_execution rather than assuming the stop succeeded.',
      input_schema: {
        type: 'object' as const,
        properties: {
          executionId: { type: 'string', description: 'UUID of the script_executions row to stop' },
          graceSeconds: { type: 'number', description: 'Seconds to wait after SIGTERM before SIGKILL (0-30, default 5). No graceful phase on Windows.' },
        },
        required: ['executionId'],
      },
    },
    handler: async (input, auth) => {
      const executionId = input.executionId as string;

      // Org axis on the execution itself (script_executions carries the DEVICE's
      // org, so a partner-wide script's run is still scoped to where it ran),
      // then the site axis and device visibility via the shared write-path gate.
      const conditions: SQL[] = [eq(scriptExecutions.id, executionId)];
      const orgCond = auth.orgCondition(scriptExecutions.orgId);
      if (orgCond) conditions.push(orgCond);
      const [execution] = await db
        .select({ id: scriptExecutions.id, deviceId: scriptExecutions.deviceId })
        .from(scriptExecutions)
        .where(and(...conditions))
        .limit(1);
      if (!execution) return JSON.stringify({ error: 'Execution not found or access denied' });

      const access = await verifyDeviceAccess(execution.deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });

      // Same service the HTTP route and the automation fan-out use, so the
      // state machine has exactly one implementation.
      const { cancelScriptExecution, deliverCancelCommand } = await import('./scriptCancellation');
      const outcome = await cancelScriptExecution({
        executionId,
        // May be a synthetic principal id; the service probes-and-degrades it
        // against `users` rather than raising 23503.
        actorId: auth.user.id,
        actorLabel: `AI assistant (${auth.user.email})`,
        graceSeconds: input.graceSeconds as number | undefined,
      });

      if (outcome.kind === 'cancelling' && !outcome.alreadyQueued) {
        await deliverCancelCommand(outcome.cancelCommandId, outcome.deviceId);
      }

      // Report the OUTCOME, never a claimed stop: only `retracted` proves the
      // script never ran, and `cancelling` is still awaiting the device.
      //
      // Each kind carries a plain-English `detail` because the bare kind names
      // are not self-describing to a model — `recovered` in particular reads as
      // "successfully resolved" when it means the opposite: the cancel was too
      // late and the script already finished on its own.
      const CANCEL_OUTCOME_DETAIL: Record<CancelOutcome['kind'], string> = {
        not_found: 'No such execution, or it is outside your access.',
        already_terminal: 'The execution had already finished; nothing was cancelled.',
        idempotent: 'A cancellation was already recorded for this execution; nothing new was sent.',
        retracted: 'Proven stopped: the script had not reached the device and the command was withdrawn.',
        recovered: 'TOO LATE — the script already finished on its own and the cancel had no effect. Read the execution to see how it ended.',
        cancelling: 'A stop was sent to the device. The script is NOT stopped yet; re-read the execution to see whether it was.',
        inconsistent: 'Refused: the execution has no paired command, so a stop cannot be proven either way.',
      };

      return JSON.stringify({
        executionId,
        outcome: outcome.kind,
        detail: CANCEL_OUTCOME_DETAIL[outcome.kind],
        ...(outcome.kind === 'already_terminal' || outcome.kind === 'idempotent'
          ? { status: outcome.status }
          : {}),
      });
    },
  });

  // ============================================
  // manage_services - Tier 3 for start/stop/restart
  // ============================================

  registerTool({
    tier: 3,
    domain: 'devices',
    searchHint: 'device system services: list, start, stop, restart',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'manage_services',
      description: 'List, start, stop, or restart system services on a device. Actions: list, start, stop, restart.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          action: { type: 'string', enum: ['list', 'start', 'stop', 'restart'], description: 'Action to perform' },
          serviceName: { type: 'string', description: 'Service name (required for start/stop/restart)' }
        },
        required: ['deviceId', 'action']
      }
    },
    // #12956 W02 (R2): EVERY path reports its device command through
    // `context.reportDeviceCommand` (supplied by the intent release worker for
    // a Wisp attempt) before it returns. The worker decides whether the
    // command was sent from this typed report, never from the string below,
    // which artifact capture and truncation may replace.
    handler: async (input, auth, context) => {
      const report = context?.reportDeviceCommand;
      const deviceId = input.deviceId as string;
      const action = input.action as string;

      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) {
        report?.({ provenance: 'refused_before_send', status: 'failed' });
        return JSON.stringify({ error: access.error });
      }

      const commandTypeMap: Record<string, string> = {
        list: 'list_services',
        start: 'start_service',
        stop: 'stop_service',
        restart: 'restart_service'
      };

      const commandType = commandTypeMap[action];
      if (!commandType) {
        report?.({ provenance: 'refused_before_send', status: 'failed' });
        return JSON.stringify({ error: `Unknown action: ${action}` });
      }

      // #12956 W02: the name sent is the one name the Wisp effect identity
      // keys and the release check reads — trimmed, and on Linux without one
      // trailing `.service` (the agent's systemd control appends it). A name
      // that cannot be sent as the service it names (another systemd unit
      // suffix) is never proposed by Wisp; any other caller sends it trimmed.
      const rawName = input.serviceName;
      let name: unknown = rawName;
      if (typeof rawName === 'string') {
        const dispatch = wispServiceDispatchName(rawName, wispServiceNameRule(access.device.osType));
        name = dispatch.ok ? dispatch.name : rawName.trim();
      }
      const result = await aiExecuteCommand(auth, 'manage_services', deviceId, commandType, {
        name
      }, { userId: auth.user.id, timeoutMs: 30000 });

      // A result without provenance cannot prove anything was or was not sent.
      report?.({
        provenance: result.provenance ?? 'server_outcome',
        // The agent's own answer when there is one (a parked row's stored
        // status is the server's marker, not the agent's).
        status: result.agentStatus ?? result.status,
        ...(result.commandId ? { commandId: result.commandId } : {}),
      });
      return JSON.stringify(commandType === LIST_SERVICES_COMMAND ? serviceListForAi(result) : result);
    }
  });

  // ============================================
  // manage_processes - Tier 2 read-only via guardrails (list), Tier 3 (kill)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'device processes, CPU and memory usage: list, kill',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'manage_processes',
      description: 'List running processes on a device with CPU and memory usage, or terminate a process. Before kill, restate the evidence tying the PID to the problem, each claim labelled verified or inferred. Actions: list, kill.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'kill'],
            description: 'Action to perform'
          },
          deviceId: { type: 'string', description: 'The device UUID' },
          processId: { type: 'string', description: 'The PID of the process to kill (required for kill action)' },
          processName: {
            type: 'string',
            description: "Process name from a prior read, recommended with PID for reviewer verification. Not rechecked live; PID reuse means no same-process guarantee."
          },
          search: { type: 'string', description: 'Filter process list by name' },
          sortBy: {
            type: 'string',
            enum: ['cpu', 'memory', 'name', 'pid'],
            description: 'Sort process list by field (default: cpu)'
          },
          limit: {
            type: 'number',
            description: 'Max processes to return (default 50, max 200)'
          }
        },
        required: ['action', 'deviceId']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const action = input.action as string;

      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) return JSON.stringify({ error: access.error });

      if (action === 'list') {
        const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);
        const result = await aiExecuteCommand(auth, 'manage_processes', deviceId, 'list_processes', {
          search: input.search ?? undefined,
          sortBy: input.sortBy ?? 'cpu',
          limit
        }, { userId: auth.user.id, timeoutMs: 30000 });

        return JSON.stringify(result);
      }

      if (action === 'kill') {
        if (!input.processId) {
          return JSON.stringify({ error: 'processId is required for kill action' });
        }

        const result = await aiExecuteCommand(auth, 'manage_processes', deviceId, 'kill_process', {
          pid: input.processId
        }, { userId: auth.user.id, timeoutMs: 30000 });

        return JSON.stringify(result);
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }
  });

  // ============================================
  // list_scripts - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'organization script library, names, descriptions, languages, OS targets and categories',
    alwaysLoad: true,
    definition: {
      name: 'list_scripts',
      description: 'Search and filter scripts in the organization library. Returns a list of matching scripts including name, description, language, OS targets, and category.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Search by script name (partial match)' },
          category: { type: 'string', description: 'Filter by script category' },
          language: { type: 'string', enum: ['powershell', 'bash', 'python', 'cmd'], description: 'Filter by script language' },
          osType: { type: 'string', enum: ['windows', 'macos', 'linux'], description: 'Filter by OS type (scripts targeting this OS)' },
          ...pageParamSchema(15, 50),
        },
      },
    },
    handler: async (input, auth) => {
      const page = readPageArgs('list_scripts', input, { defaultLimit: 15, maxLimit: 50 });
      if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
      const { limit, offset, fingerprint } = page;

      const conditions: SQL[] = [isNull(scripts.deletedAt)];
      const orgCondition = auth.orgCondition(scripts.orgId);
      if (orgCondition) conditions.push(or(orgCondition, ownPartnerWideScript())!);

      if (input.search) {
        const searchPattern = '%' + escapeLike(input.search as string) + '%';
        conditions.push(sql`${scripts.name} ILIKE ${searchPattern}`);
      }
      if (input.category) conditions.push(eq(scripts.category, input.category as string));
      if (input.language) conditions.push(eq(scripts.language, input.language as typeof scripts.language.enumValues[number]));
      if (input.osType) conditions.push(sql`${scripts.osTypes} @> ARRAY[${input.osType}]::text[]`);

      const results = await db
        .select({
          id: scripts.id,
          name: scripts.name,
          description: scripts.description,
          language: scripts.language,
          osTypes: scripts.osTypes,
          category: scripts.category,
          createdAt: scripts.createdAt,
        })
        .from(scripts)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(scripts.updatedAt), desc(scripts.id))
        .limit(limit + 1)
        .offset(offset);

      const envelope = pageEnvelope({ key: 'scripts', items: results, limit, offset, fingerprint });
      return JSON.stringify({ ...envelope, count: envelope.showing });
    },
  });

  // ============================================
  // get_script_details - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'script parameters, versions, execution statistics and optional source content',
    definition: {
      name: 'get_script_details',
      description: 'Get script details including parameters, version history, and execution statistics. Script content is omitted unless explicitly requested and may be minimized in AI transcripts.',
      input_schema: {
        type: 'object' as const,
        properties: {
          scriptId: { type: 'string', description: 'UUID of the script' },
          includeContent: { type: 'boolean', description: 'Include the script content (default false)' },
          includeVersionHistory: { type: 'boolean', description: 'Include version history (default false)' },
          includeExecutionStats: { type: 'boolean', description: 'Include execution statistics (default false)' },
        },
        required: ['scriptId'],
      },
    },
    handler: async (input, auth) => {
      const scriptId = input.scriptId as string;
      const includeContent = (input.includeContent as boolean) ?? false;
      const includeVersionHistory = (input.includeVersionHistory as boolean) ?? false;
      const includeExecutionStats = (input.includeExecutionStats as boolean) ?? false;

      // Query script with org scoping
      const conditions: SQL[] = [eq(scripts.id, scriptId), isNull(scripts.deletedAt)];
      const orgCond = auth.orgCondition(scripts.orgId);
      if (orgCond) conditions.push(or(orgCond, ownPartnerWideScript())!);

      const [script] = await db
        .select()
        .from(scripts)
        .where(and(...conditions))
        .limit(1);

      if (!script) {
        return JSON.stringify({ error: 'Script not found or access denied' });
      }

      const [headDigest] = await db
        .select({ contentDigest: scriptVersions.contentDigest })
        .from(scriptVersions)
        .where(and(eq(scriptVersions.scriptId, script.id), eq(scriptVersions.version, script.version)))
        .limit(1);

      const result: Record<string, unknown> = {
        id: script.id,
        name: script.name,
        description: script.description,
        category: script.category,
        language: script.language,
        osTypes: script.osTypes,
        parameters: script.parameters,
        timeoutSeconds: script.timeoutSeconds,
        runAs: script.runAs,
        isSystem: script.isSystem,
        version: script.version,
        // Digest of the head version's content (sha256 of NFC, CRLF->LF text;
        // scriptVersions.sha256Content). Content itself is omitted over MCP, so
        // this is how a caller pins exactly what run_script will execute. Null
        // only for a legacy script with no version row.
        contentSha256: headDigest?.contentDigest ?? null,
        createdBy: script.createdBy,
        createdAt: script.createdAt,
        updatedAt: script.updatedAt,
      };

      if (includeContent) {
        result.content = script.content;
      }

      if (includeVersionHistory) {
        const versions = await db
          .select({
            id: scriptVersions.id,
            version: scriptVersions.version,
            changelog: scriptVersions.changelog,
            createdBy: scriptVersions.createdBy,
            createdAt: scriptVersions.createdAt,
          })
          .from(scriptVersions)
          .where(eq(scriptVersions.scriptId, scriptId))
          .orderBy(desc(scriptVersions.version))
          .limit(10);

        result.versionHistory = versions;
      }

      if (includeExecutionStats) {
        // Execution stats are device-attributable rows reached without naming a
        // device: scope them to the caller's org AND to BOTH access axes. The
        // exact-device axis applies on its own for a device-LESS analysis run
        // (#6086); the SITE axis is the human counterpart and is a separate
        // narrowing — a site-restricted technician carries `allowedSiteIds`
        // and no `allowedDeviceIds`, so the device guard alone is a silent
        // no-op for them and they read counts/avg duration for every site in
        // the org (audit 2026-09-17 §1.1). `script_executions.device_id` is
        // NOT NULL with an FK to `devices`, so the join below is lossless and
        // the unrestricted caller's aggregate is unchanged — the same shape
        // `get_script_execution_history` already uses.
        const statsConditions: SQL[] = [eq(scriptExecutions.scriptId, scriptId)];
        const statsOrgCondition = auth.orgCondition(scriptExecutions.orgId);
        if (statsOrgCondition) statsConditions.push(statsOrgCondition);
        const statsDeviceCondition = deviceScopeCondition(auth, scriptExecutions.deviceId);
        if (statsDeviceCondition) statsConditions.push(statsDeviceCondition);
        const statsSiteCondition = siteScopeCondition(auth, devices.siteId);
        if (statsSiteCondition) statsConditions.push(statsSiteCondition);

        const [stats] = await db
          .select({
            totalExecutions: sql<number>`count(*)::int`,
            // One bucket per execution_status value, derived from the enum so a
            // status added later is counted too (#5322: queued and cancelling
            // runs were in totalExecutions but in no bucket).
            ...executionStatusCountColumns(),
            avgDurationSeconds: sql<number>`avg(extract(epoch from (${scriptExecutions.completedAt} - ${scriptExecutions.startedAt})))::numeric(10,2)`,
          })
          .from(scriptExecutions)
          .innerJoin(devices, eq(devices.id, scriptExecutions.deviceId))
          .where(and(...statsConditions));

        result.executionStats = stats;
        // The numbers above are narrowed but look org-wide on the wire, so the
        // model reports them as the script's whole history. Say what they cover
        // (review #6110).
        if (auth.allowedSiteIds !== undefined || auth.allowedDeviceIds !== undefined) {
          result.executionStatsScopeNote =
            'These execution statistics cover only the devices within your access scope, not every device in the organization.';
        }
      }

      return JSON.stringify(result);
    },
  });

  // ============================================
  // list_script_templates - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'built-in script templates and starting points for common tasks',
    definition: {
      name: 'list_script_templates',
      description: 'Browse available script templates for common tasks. Templates are pre-built scripts that can be used as starting points.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Search by template name (partial match)' },
          category: { type: 'string', description: 'Filter by template category' },
          limit: { type: 'number', description: 'Max results to return (default 20, max 50)' },
        },
      },
    },
    handler: async (input, _auth) => {
      const conditions: SQL[] = [];

      if (input.search) {
        const searchPattern = '%' + escapeLike(input.search as string) + '%';
        conditions.push(sql`${scriptTemplates.name} ILIKE ${searchPattern}`);
      }
      if (input.category) conditions.push(eq(scriptTemplates.category, input.category as string));

      const limit = Math.min(Math.max(1, Number(input.limit) || 20), 50);

      const results = await db
        .select({
          id: scriptTemplates.id,
          name: scriptTemplates.name,
          description: scriptTemplates.description,
          language: scriptTemplates.language,
          category: scriptTemplates.category,
          rating: scriptTemplates.rating,
        })
        .from(scriptTemplates)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(scriptTemplates.rating))
        .limit(limit);

      return JSON.stringify({ templates: results, count: results.length });
    },
  });

  // ============================================
  // get_script_execution_history - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'script run history per script or per device; did it run, status, exit codes, stdout, stderr and timing',
    // #10417: deviceId routes through the central verifyDeviceAccess gate
    // (helper lock, exact-device membership, org, site) before the handler runs.
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_script_execution_history',
      description: 'Past script runs, newest first: for one script (scriptId), on one device (deviceId: every script run there), or both. Shows script name, status, exit code, stdout/stderr and timing.',
      input_schema: {
        type: 'object' as const,
        properties: {
          scriptId: { type: 'string', description: 'Script UUID; omit with deviceId to list every script run on that device' },
          deviceId: { type: 'string', description: 'Device UUID: runs on this device only' },
          since: { type: 'string', description: 'ISO 8601 time: only runs created at or after it' },
          limit: { type: 'number', description: 'Max results to return (default 10, max 50)' },
        },
      },
    },
    handler: async (input, auth) => {
      // A supplied-but-malformed id is refused, never dropped: dropping a bad
      // scriptId next to a deviceId would silently widen to every script.
      for (const key of ['scriptId', 'deviceId'] as const) {
        if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key] === '')) {
          return JSON.stringify({ error: `${key} must be a non-empty UUID string`, code: 'VALIDATION_ERROR' });
        }
      }
      const scriptId = input.scriptId as string | undefined;
      const deviceId = input.deviceId as string | undefined;
      if (!scriptId && !deviceId) {
        return JSON.stringify({ error: 'Provide scriptId or deviceId', code: 'VALIDATION_ERROR' });
      }
      let since: Date | undefined;
      if (input.since !== undefined && input.since !== null && input.since !== '') {
        since = new Date(String(input.since));
        if (Number.isNaN(since.getTime())) {
          return JSON.stringify({ error: 'since must be an ISO 8601 time', code: 'VALIDATION_ERROR' });
        }
      }

      if (scriptId) {
        // Verify the script belongs to the user's org before returning execution
        // data. Partner-wide/system scripts have org_id NULL — same guard as
        // run_script, or the history of the repo's default ownership shape would
        // read as "Script not found".
        const scriptConditions: SQL[] = [eq(scripts.id, scriptId), isNull(scripts.deletedAt)];
        const orgCondition = auth.orgCondition(scripts.orgId);
        if (orgCondition) scriptConditions.push(or(isNull(scripts.orgId), orgCondition)!);

        const [script] = await db
          .select({ id: scripts.id })
          .from(scripts)
          .where(and(...scriptConditions))
          .limit(1);

        if (!script) return JSON.stringify({ error: 'Script not found' });
      }

      const limit = Math.min(Math.max(1, Number(input.limit) || 10), 50);

      // Tenancy rides the execution's own denormalised org_id (NOT NULL for
      // every source kind) and the device's CURRENT site, exactly as for the
      // scriptId path; the deviceId predicate only narrows further.
      const executionConditions: SQL[] = [];
      if (scriptId) executionConditions.push(eq(scriptExecutions.scriptId, scriptId));
      if (deviceId) executionConditions.push(eq(scriptExecutions.deviceId, deviceId));
      if (since) executionConditions.push(gte(scriptExecutions.createdAt, since));
      const executionOrgCondition = auth.orgCondition(scriptExecutions.orgId);
      if (executionOrgCondition) executionConditions.push(executionOrgCondition);
      if (auth.allowedDeviceIds !== undefined) {
        executionConditions.push(inArray(scriptExecutions.deviceId, auth.allowedDeviceIds));
      }
      if (auth.allowedSiteIds !== undefined) {
        executionConditions.push(inArray(devices.siteId, auth.allowedSiteIds));
      }

      const results = await db
        .select({
          id: scriptExecutions.id,
          scriptId: scriptExecutions.scriptId,
          // Technician-authored library name; NULL for a proposal-backed run
          // (no library script) or a script the caller's RLS does not show.
          scriptName: scripts.name,
          sourceKind: scriptExecutions.sourceKind,
          triggerType: scriptExecutions.triggerType,
          deviceId: scriptExecutions.deviceId,
          status: scriptExecutions.status,
          exitCode: scriptExecutions.exitCode,
          stdout: sql<string | null>`left(${scriptExecutions.stdout}, 16385)`,
          stderr: sql<string | null>`left(${scriptExecutions.stderr}, 8193)`,
          errorMessage: scriptExecutions.errorMessage, outputPurgedAt: scriptExecutions.outputPurgedAt, // #4342 W2: set = output removed by retention, not "no output"
          createdAt: scriptExecutions.createdAt,
          startedAt: scriptExecutions.startedAt,
          completedAt: scriptExecutions.completedAt,
          cancelPrevStatus: scriptExecutions.cancelPrevStatus,
        })
        .from(scriptExecutions)
        .innerJoin(devices, eq(devices.id, scriptExecutions.deviceId))
        .leftJoin(scripts, eq(scripts.id, scriptExecutions.scriptId))
        .where(and(...executionConditions))
        .orderBy(desc(scriptExecutions.createdAt))
        // One extra row tells the model more runs exist (narrow with since).
        .limit(limit + 1);

      const hasMore = results.length > limit;
      const executions = results.slice(0, limit).map(({ cancelPrevStatus, ...execution }) => ({
        ...execution,
        ...neverReachedDeviceFields(execution.status, cancelPrevStatus),
        ...(execution.stdout && execution.stdout.length > 16_384
          ? { stdout: execution.stdout.slice(0, 16_384), stdoutTruncated: true }
          : {}),
        ...(execution.stderr && execution.stderr.length > 8_192
          ? { stderr: execution.stderr.slice(0, 8_192), stderrTruncated: true }
          : {}),
      }));
      return JSON.stringify({ executions, count: executions.length, hasMore });
    },
  });

  // ============================================
  // get_script_execution - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'single script execution by ID, current status, exit code, output and timing',
    definition: {
      name: 'get_script_execution',
      description: "Get execution status, exit code, stdout/stderr and timing. Use for external runs or run_script timeouts: timeout means the 60s wait expired, not script failure. Recheck that executionId before changing the script; other run_script outcomes are final.",
      input_schema: {
        type: 'object' as const,
        properties: {
          executionId: { type: 'string', description: 'UUID of the script execution to fetch' },
          stdoutOffset: { type: 'number', description: 'Character offset into stdout (default 0)' },
          stdoutMaxChars: { type: 'number', description: 'Max stdout chars to return (default 5000, max 5000)' },
          stderrMaxChars: { type: 'number', description: 'Max stderr chars to return (default 1500, max 8000)' },
        },
        required: ['executionId'],
      },
    },
    handler: async (input, auth) => {
      // TENANCY MOVED: the org predicate used to ride `scripts.orgId` through
      // the inner join (with an `isNull` carve-out for partner-wide/system
      // scripts). With a left join that predicate would be NULL — and
      // therefore not true — for every proposal row, so it is re-anchored on
      // the execution's OWN denormalised org_id, which is the column RLS and
      // the device-move restamp already maintain and which is NOT NULL for
      // every execution regardless of source.
      const orgCond = auth.orgCondition(scriptExecutions.orgId);

      // A-W05 (5c): stdout/stderr are windowed at the SQL layer so a
      // megabyte-scale execution log never has to round-trip through Node
      // before being cut down to size.
      const stdoutOffset = Math.max(0, Math.trunc(Number(input.stdoutOffset)) || 0);
      // A-W05 (5c follow-up): the plan's 6000/2000 defaults measured 8 656
      // raw chars once metadata/JSON overhead was included — over the 8 000
      // budget. 5000/1500 measured 7 132; lowered accordingly.
      // Fix 4b: lowered from 16000 to 5000 — the raw-char cap alone doesn't
      // bound the JSON-escaped cost (control chars/backslashes), so it's
      // shrunk further below by escaped length before it goes out.
      const stdoutMax = Math.min(Math.max(1, Math.trunc(Number(input.stdoutMaxChars)) || 5000), 5000);
      const stderrMax = Math.min(Math.max(1, Math.trunc(Number(input.stderrMaxChars)) || 1500), 8000);

      const [execution] = await db
        .select({
          id: scriptExecutions.id,
          sourceKind: scriptExecutions.sourceKind,
          scriptId: scriptExecutions.scriptId,
          proposalId: scriptExecutions.proposalId,
          scriptName: scripts.name,
          scriptLanguage: scripts.language,
          language: scriptExecutions.language,
          timeoutSeconds: scriptExecutions.timeoutSeconds,
          reviewRiskTier: scriptExecutions.reviewRiskTier,
          reviewSummary: scriptExecutions.reviewSummary,
          approvalMethod: scriptExecutions.approvalMethod,
          deviceId: scriptExecutions.deviceId,
          deviceHostname: devices.hostname,
          deviceSiteId: devices.siteId,
          status: scriptExecutions.status,
          exitCode: scriptExecutions.exitCode,
          stdout: sql<string>`substr(coalesce(${scriptExecutions.stdout}, ''), ${stdoutOffset + 1}, ${stdoutMax})`,
          stdoutChars: sql<number>`length(coalesce(${scriptExecutions.stdout}, ''))`,
          stderr: sql<string>`left(coalesce(${scriptExecutions.stderr}, ''), ${stderrMax})`,
          stderrChars: sql<number>`length(coalesce(${scriptExecutions.stderr}, ''))`,
          errorMessage: scriptExecutions.errorMessage, outputPurgedAt: scriptExecutions.outputPurgedAt, // #4342 W2: set = output removed by retention, not "no output"
          startedAt: scriptExecutions.startedAt,
          completedAt: scriptExecutions.completedAt,
          createdAt: scriptExecutions.createdAt,
          cancelPrevStatus: scriptExecutions.cancelPrevStatus,
        })
        .from(scriptExecutions)
        // LEFT, not INNER: a proposal-backed row has no scripts parent.
        .leftJoin(scripts, eq(scriptExecutions.scriptId, scripts.id))
        .leftJoin(devices, eq(scriptExecutions.deviceId, devices.id))
        .where(and(
          eq(scriptExecutions.id, input.executionId as string),
          ...(orgCond ? [orgCond] : []),
        ))
        .limit(1);

      if (!execution || (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(execution.deviceId))) {
        return JSON.stringify({ error: 'Execution not found' });
      }
      // Site axis: same rule verifyDeviceAccess applies on the write path.
      if (auth.canAccessSite && !auth.canAccessSite(execution.deviceSiteId)) {
        return JSON.stringify({ error: 'Execution not found' });
      }

      const { deviceSiteId: _siteId, stdoutChars: stdoutCharsRaw, stderrChars: stderrCharsRaw, cancelPrevStatus, ...rest } = execution;
      const result = { ...rest, ...neverReachedDeviceFields(rest.status, cancelPrevStatus) };
      const stdoutChars = Number(stdoutCharsRaw);
      const stderrChars = Number(stderrCharsRaw);
      // Fix 4b: a raw-char cap alone doesn't bound the JSON-escaped cost
      // (control chars/backslashes can cost up to 6x their raw count once
      // escaped), which can blow the overall compaction budget and get the
      // whole result replaced by a digest — losing stdout the caller was
      // told via stdoutNextOffset it could read. Shrink by escaped length,
      // in whole code points, before computing the offset fields below.
      const stdout = shrinkToJsonBudget(result.stdout, STDOUT_JSON_BUDGET_CHARS);
      const stderr = shrinkToJsonBudget(result.stderr, STDERR_JSON_BUDGET_CHARS);
      // Fix 5: `stdout`/`stderr` were windowed at the SQL layer with Postgres
      // `substr`/`length`, which count CHARACTERS (Unicode code points) —
      // never JS's UTF-16 `.length`, which counts 2 for an astral character
      // like an emoji. Mixing the two units here would compute a
      // stdoutNextOffset that lands mid-character on the next SQL substr.
      const stdoutCodePoints = Array.from(stdout).length;
      const stderrCodePoints = Array.from(stderr).length;
      return JSON.stringify({
        execution: shapeExecutionRow({
          ...result,
          stdout,
          stderr,
          stdoutChars,
          stdoutOffset,
          // `stdoutNextOffset` is the sibling key `compactToolResultForChat`
          // (A-W05 Q3) keys off of to recognise this as a deliberately-sized
          // window and never re-cut it during generic compaction.
          stdoutNextOffset: stdoutOffset + stdoutCodePoints,
          stdoutHasMore: stdoutOffset + stdoutCodePoints < stdoutChars,
          stderrChars,
          // stderr has no offset param (always read from 0); stderrNextOffset
          // exists purely so the compactor's structural check protects it too.
          stderrNextOffset: stderrCodePoints,
          stderrTruncated: stderrCodePoints < stderrChars,
        }),
      });
    },
  });

  // ============================================
  // search_script_library - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'script search across organization scripts and built-in templates by category, language or OS',
    definition: {
      name: 'search_script_library',
      description: 'Search the script library including org scripts and built-in templates. Filter by category, language, OS, or search text.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Partial match on script name or description' },
          category: { type: 'string', description: 'Filter by category name' },
          language: { type: 'string', enum: ['powershell', 'bash', 'python', 'cmd', 'zsh'], description: 'Filter by scripting language' },
          osType: { type: 'string', enum: ['windows', 'macos', 'linux'], description: 'Filter by supported OS (checks osTypes array)' },
          includeTemplates: { type: 'boolean', description: 'Include built-in script templates (default false)' },
          limit: { type: 'number', description: 'Max results to return (default 25, max 100)' },
        },
      },
    },
    handler: async (input, auth) => {
      const limit = Math.min(Math.max((input.limit as number) || 25, 1), 100);
      const search = input.search as string | undefined;
      const category = input.category as string | undefined;
      const language = input.language as string | undefined;
      const osType = input.osType as string | undefined;
      const includeTemplates = (input.includeTemplates as boolean) ?? false;

      // Query org scripts
      const conditions: SQL[] = [isNull(scripts.deletedAt)];
      const orgCond = auth.orgCondition(scripts.orgId);
      if (orgCond) conditions.push(orgCond);

      if (search) {
        const pattern = '%' + escapeLike(search) + '%';
        conditions.push(
          sql`(${scripts.name} ILIKE ${pattern} OR ${scripts.description} ILIKE ${pattern})`
        );
      }
      if (category) conditions.push(eq(scripts.category, category));
      if (language) conditions.push(eq(scripts.language, language as typeof scripts.language.enumValues[number]));
      if (osType) conditions.push(sql`${sql.param(osType)} = ANY(${scripts.osTypes})`);

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const orgScripts = await db
        .select({
          id: scripts.id,
          name: scripts.name,
          description: scripts.description,
          category: scripts.category,
          language: scripts.language,
          osTypes: scripts.osTypes,
          version: scripts.version,
          isSystem: scripts.isSystem,
          createdAt: scripts.createdAt,
        })
        .from(scripts)
        .where(whereClause)
        .orderBy(desc(scripts.updatedAt))
        .limit(limit);

      const [countResult] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(scripts)
        .where(whereClause);
      const totalOrgScripts = countResult?.count ?? 0;

      // Optionally query built-in templates
      let templates: Array<{
        id: string;
        name: string;
        description: string | null;
        category: string | null;
        language: string | null;
        isBuiltIn: boolean;
        source: string;
      }> = [];
      let totalTemplates = 0;

      if (includeTemplates) {
        const tplConditions: SQL[] = [];
        if (search) {
          const pattern = '%' + escapeLike(search) + '%';
          tplConditions.push(
            sql`(${scriptTemplates.name} ILIKE ${pattern} OR ${scriptTemplates.description} ILIKE ${pattern})`
          );
        }
        if (category) tplConditions.push(eq(scriptTemplates.category, category));
        if (language) tplConditions.push(eq(scriptTemplates.language, language as typeof scriptTemplates.language.enumValues[number]));

        const tplWhere = tplConditions.length > 0 ? and(...tplConditions) : undefined;

        const tplRows = await db
          .select({
            id: scriptTemplates.id,
            name: scriptTemplates.name,
            description: scriptTemplates.description,
            category: scriptTemplates.category,
            language: scriptTemplates.language,
            isBuiltIn: scriptTemplates.isBuiltIn,
          })
          .from(scriptTemplates)
          .where(tplWhere)
          .limit(limit);

        templates = tplRows.map(t => ({ ...t, source: 'template' }));

        const [tplCount] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(scriptTemplates)
          .where(tplWhere);
        totalTemplates = tplCount?.count ?? 0;
      }

      return JSON.stringify({
        scripts: orgScripts.map(s => ({ ...s, source: 'library' })),
        templates,
        totalMatches: totalOrgScripts + totalTemplates,
        totalOrgScripts,
        totalTemplates,
      });
    },
  });

  // ============================================
  // manage_scheduled_tasks - Tier 1 base, with action escalation
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'Windows scheduled tasks: list, run, disable, enable',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'manage_scheduled_tasks',
      description: 'List, run, enable, or disable Windows scheduled tasks on a device. Actions: list, run, disable, enable.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          action: {
            type: 'string',
            enum: ['list', 'run', 'disable', 'enable'],
            description: 'Action to perform on scheduled tasks'
          },
          taskName: {
            type: 'string',
            description: 'Full scheduled-task path (e.g. \\Microsoft\\Windows\\...\\TaskName) — required for run/disable/enable'
          },
          search: { type: 'string', description: 'Filter task list by name (only for list action)' }
        },
        required: ['deviceId', 'action']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const action = input.action as string;

      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) return JSON.stringify({ error: access.error });

      const { CommandTypes } = await getCommandQueue();
      const commandTypeMap: Record<string, string> = {
        list: CommandTypes.TASKS_LIST,
        run: CommandTypes.TASK_RUN,
        disable: CommandTypes.TASK_DISABLE,
        enable: CommandTypes.TASK_ENABLE,
      };

      const commandType = commandTypeMap[action];
      if (!commandType) return JSON.stringify({ error: `Unknown action: ${action}` });

      const payload: Record<string, unknown> = {};
      if (action === 'list') {
        if (input.search) payload.search = input.search;
      } else {
        if (!input.taskName) return JSON.stringify({ error: 'taskName is required for this action' });
        // Agent reads the full Task Scheduler path from `path`, not `taskName`.
        payload.path = input.taskName;
      }

      const result = await aiExecuteCommand(auth, 'manage_scheduled_tasks', deviceId, commandType, payload, {
        userId: auth.user.id,
        timeoutMs: 30000
      });

      return JSON.stringify(result);
    }
  });

  // ============================================
  // registry_operations - Tier 2 base, with action escalation
  //
  // Base raised 1 -> 2 (2026-09-17 AI tool ROLE audit §2.4, privileged-read precedent):
  // every action dispatches a real agent command, whose HTTP path requires
  // devices:execute + MFA (routes/devices/commands.ts:49). read_key/get_value
  // are classified in TIER2_ACTIONS and the writes in TIER3_ACTIONS; the base
  // tier is what an UNCLASSIFIED action would fall back to, and Tier 1 there
  // meant no approval gate and no audit-tier prompt.
  // ============================================

  registerTool({
    tier: 2,
    domain: 'devices',
    searchHint: 'Windows registry: read key, get value, set value, create key, delete key',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'registry_operations',
      description: 'Read or modify Windows registry keys and values on a device. Actions: read_key, get_value, set_value, create_key, delete_key.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['read_key', 'get_value', 'set_value', 'create_key', 'delete_key'],
            description: 'Registry operation to perform'
          },
          deviceId: { type: 'string', description: 'The device UUID' },
          keyPath: {
            type: 'string',
            description: 'Full registry key path (e.g. HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion)'
          },
          valueName: { type: 'string', description: 'Registry value name (for get_value/set_value)' },
          valueData: { type: 'string', description: 'Data to write (for set_value)' },
          valueType: {
            type: 'string',
            enum: ['REG_SZ', 'REG_DWORD', 'REG_QWORD', 'REG_BINARY', 'REG_EXPAND_SZ', 'REG_MULTI_SZ'],
            description: 'Registry value type (for set_value)'
          }
        },
        required: ['action', 'deviceId', 'keyPath']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const action = input.action as string;

      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) return JSON.stringify({ error: access.error });

      const { CommandTypes } = await getCommandQueue();

      const commandTypeMap: Record<string, string> = {
        read_key: CommandTypes.REGISTRY_VALUES,
        get_value: CommandTypes.REGISTRY_GET,
        set_value: CommandTypes.REGISTRY_SET,
        create_key: CommandTypes.REGISTRY_KEY_CREATE,
        delete_key: CommandTypes.REGISTRY_KEY_DELETE,
      };

      const commandType = commandTypeMap[action];
      if (!commandType) return JSON.stringify({ error: `Unknown action: ${action}` });

      // Agent reads {hive, path, name, type, data} (internal/remote/tools/registry.go),
      // not a single keyPath/valueName/valueData/valueType shape. Split the
      // tool's keyPath into hive + path so the payload matches what the agent
      // actually parses.
      const { hive, path } = splitRegistryKeyPath(input.keyPath as string);

      // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
      // outright, regardless of the caller's permission — this tool
      // does not go through routes/systemTools/registry.ts (it calls
      // aiExecuteCommand directly), so it must carry its own copy of the
      // same check the REST registry routes apply.
      if (isDeniedRegistryTarget(hive, path)) {
        return JSON.stringify({ error: 'Access to this registry path is not permitted' });
      }

      const payload: Record<string, unknown> = { hive, path };

      if (input.valueName) payload.name = input.valueName;
      if (input.valueData !== undefined) payload.data = input.valueData;
      if (input.valueType) payload.type = input.valueType;

      const result = await aiExecuteCommand(auth, 'registry_operations', deviceId, commandType, payload, {
        userId: auth.user.id,
        timeoutMs: 30000,
      });

      return JSON.stringify(result);
    }
  });
}

function shapeExecutionRow(row: {
  sourceKind: 'library' | 'proposal'; proposalId: string | null;
  scriptName: string | null; language: string | null; scriptLanguage: string | null;
  timeoutSeconds: number | null; [key: string]: unknown;
}) {
  return {
    ...row,
    // A proposal has no library name. Say so plainly rather than rendering an
    // empty string the assistant might read as "the script was deleted".
    scriptName: row.scriptName ?? (row.sourceKind === 'proposal' ? 'AI-authored proposal' : null),
    language: row.language ?? row.scriptLanguage ?? null,
  };
}

// Extended by Task 21 (runScriptHandler) — keep as a plain object literal
// rather than reassigning it, so later work can merge into the same export.
export const __testOnly = { shapeExecutionRow, runScriptHandler };

/** `<status>Count` for every execution_status value, e.g. `queuedCount`. */
function executionStatusCountColumns(): Record<string, SQL<number>> {
  return Object.fromEntries(
    executionStatusEnum.enumValues.map((status) => [
      `${status}Count`,
      sql<number>`count(*) filter (where ${scriptExecutions.status} = ${status})::int`,
    ]),
  );
}

/**
 * #13159 — a run cancelled while still pending/queued never reached the device.
 * Its startedAt→completedAt span is queue time to cancel time, not a runtime, so
 * say so explicitly instead of letting a model read it as "ran for 23s".
 */
function neverReachedDeviceFields(status: string, cancelPrevStatus: string | null | undefined) {
  return isCancelledBeforeDelivery(status, cancelPrevStatus)
    ? {
        reachedDevice: false,
        note: 'Cancelled before it reached the device: the script never started. startedAt/completedAt are queue and cancel times, not a runtime; there is no duration or exit code.',
      }
    : {};
}
