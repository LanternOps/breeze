/**
 * The ONLY door AI code may use to reach a device (#5022 W01, spec OD-1).
 *
 * `AuthContext.aiOrigin` is the in-process carrier, but no insert chokepoint
 * receives an AuthContext -- `queueCommand` takes a userId plus an options bag,
 * `insertQueuedCommandInTransaction` takes a small input object,
 * `dispatchPreparedCommand` takes ExecuteCommandOptions -- and the AI handlers
 * already reduce auth to `auth.user.id` before calling them. So the origin has
 * to be passed explicitly.
 *
 * Every function here takes `auth` and `toolName` as REQUIRED positional
 * arguments and throws when the origin is absent, which converts "remember to
 * pass it" into a runtime failure plus (with `aiDispatch.contract.test.ts`) a
 * source scan -- the only control this repo has a good record with. Code review
 * has caught registration-shaped omissions 0/5 times here; contract tests have
 * caught them 5/5.
 *
 * Every entry point here that reaches a device ALSO runs
 * the per-device remote-tools policy (`services/aiRemoteToolsPolicy.ts`) for
 * the command families the REST `/system-tools` routes gate, before anything
 * is queued or sent. A refusal comes back through the entry point's existing
 * refusal channel (`status:'failed'` / `error` / `ok:false`) or, where the
 * result has none, as a thrown `RemoteToolsDisabledByPolicyError`. The
 * contract test `aiRemoteToolsPolicy.contract.test.ts` fails if an exported
 * entry point stops calling the check.
 *
 * Every entry point that takes a command type also refuses a raw network
 * isolation command (#10919, `RawNetworkIsolationCommandError` below).
 */
import {
  executeCommand,
  executeCommandWithCallerPrecheck,
  executeCommandWithSystemPrecheck,
  queueCommand,
  queueCommandForExecution,
  insertQueuedCommandInTransaction,
  type ExecuteCommandOptions,
  type CommandPayload,
  type CommandType,
  type CommandResult,
  type QueuedCommand,
  type QueueCommandForExecutionResult,
} from './commandQueue';
import {
  dispatchDeviceCommand,
  type DispatchDeviceCommandInput,
  type DispatchDeviceCommandResult,
} from './dispatchDeviceCommand';
import {
  dispatchScriptToDevice,
  type DispatchScriptInput,
  type DispatchScriptResult,
} from './scriptDispatch';
import {
  assertAiRemoteToolsAllowed,
  checkAiRemoteToolsPolicy,
  REMOTE_TOOLS_DISABLED_BY_POLICY,
  RemoteToolsDisabledByPolicyError,
  type AiRemoteToolsDecision,
} from './aiRemoteToolsPolicy';
import type { AiOriginRef } from '@breeze/shared';
import { isNetworkIsolationCommand, USE_NETWORK_ISOLATION_ROUTES } from './networkIsolation/bypass';
import { hasDbAccessContext } from '../db';
import { reportCommandResult } from './deviceCommandReports';
import { dbAccessContextFromAuth, type AuthContext } from '../middleware/auth';

/**
 * #10919: an AI surface never issues a raw isolation command. Starting goes through
 * `startNetworkIsolation`, releasing through the four-eyes `release_containment` tool, and both
 * reach the device through the isolation service, never through this module. Refused here, first,
 * on every entry point (`networkIsolation.issuers.contract.test.ts` scans for it). Delivery
 * binding cancels anything that slips past.
 */
export class RawNetworkIsolationCommandError extends Error {
  readonly code = USE_NETWORK_ISOLATION_ROUTES;
  constructor(toolName: string) {
    super(`[aiDispatch] tool "${toolName}" tried to queue a raw network-isolation command; ${USE_NETWORK_ISOLATION_ROUTES}`);
    this.name = 'RawNetworkIsolationCommandError';
  }
}

function refuseRawNetworkIsolation(type: CommandType | string, payload: unknown): boolean {
  return isNetworkIsolationCommand(String(type), payload);
}

/** The only parts of an AuthContext this module reads. */
type AiAuth = Pick<AuthContext, 'aiOrigin'> & Partial<Pick<AuthContext, 'principal'>>;

/**
 * #5137: whether a tool call acts as a person in their own session (chat), so
 * the claim re-checks that person's permission before delivery. Decided here
 * from the principal, never by the tool.
 */
function inOwnSession(auth: AiAuth): boolean {
  return auth.principal?.kind === 'user_session';
}

/** Transaction handle accepted by `insertQueuedCommandInTransaction`. */
type CommandQueueTx = Parameters<typeof insertQueuedCommandInTransaction>[0];
type QueuedCommandInput = Parameters<typeof insertQueuedCommandInTransaction>[1];

export class MissingAiOriginError extends Error {
  constructor(toolName: string) {
    super(
      `[aiDispatch] tool "${toolName}" reached the device with no AuthContext.aiOrigin. `
        + 'Every AI surface must mint one (agentAuthContext / streamingSessionManager / '
        + 'mcpToolExecutionLedger). Dispatching unattributed device work is refused.',
    );
    this.name = 'MissingAiOriginError';
  }
}

export function requireAiOrigin(auth: AiAuth, toolName: string): AiOriginRef {
  if (!auth.aiOrigin) throw new MissingAiOriginError(toolName);
  return auth.aiOrigin;
}

/**
 * Dispatch to a device and WAIT for the result, from an AI tool handler.
 *
 * Takes the full AuthContext (not just the origin) because of the
 * self-managed path (#7918): a handler for a tool that declares
 * `selfManagedDbContext` runs with NO DB context, so the device precheck needs
 * one built from the caller — opened short, before the wait, by
 * `executeCommandWithCallerPrecheck`. Under an ambient context (every other
 * tool's per-call transaction) this is `executeCommand` exactly as before.
 */
export async function aiExecuteCommand(
  auth: AuthContext,
  toolName: string,
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  options: Omit<ExecuteCommandOptions, 'aiOrigin'> = {},
): Promise<CommandResult> {
  const aiOrigin = requireAiOrigin(auth, toolName);
  // Both refusals return before any command row exists (#12956 W02: a Wisp
  // attempt's disposition reads `provenance`, never the error text). Every
  // result is reported to an open device-command report scope (a Wisp
  // release; deviceCommandReports.ts), so the handler need not.
  if (refuseRawNetworkIsolation(type, payload)) {
    return reportCommandResult({ status: 'failed', error: USE_NETWORK_ISOLATION_ROUTES, provenance: 'refused_before_send' });
  }
  const policy = await checkAiRemoteToolsPolicy(deviceId, type);
  if (!policy.allowed) return reportCommandResult({ status: 'failed', error: policy.error, provenance: 'refused_before_send' });
  if (!hasDbAccessContext()) {
    return reportCommandResult(await executeCommandWithCallerPrecheck(
      deviceId, type, payload, dbAccessContextFromAuth(auth), { ...options, aiOrigin },
    ));
  }
  return reportCommandResult(await executeCommand(deviceId, type, payload, { ...options, aiOrigin }));
}

/** Context-free dispatch with a short, tenant-bound device precheck. */
export async function aiExecuteCommandWithSystemPrecheck(
  auth: AiAuth,
  toolName: string,
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload,
  options: Omit<Parameters<typeof executeCommandWithSystemPrecheck>[3], 'aiOrigin'>,
): Promise<CommandResult> {
  const aiOrigin = requireAiOrigin(auth, toolName);
  if (refuseRawNetworkIsolation(type, payload)) {
    return reportCommandResult({ status: 'failed', error: USE_NETWORK_ISOLATION_ROUTES, provenance: 'refused_before_send' });
  }
  const policy = await checkAiRemoteToolsPolicy(deviceId, type);
  if (!policy.allowed) return reportCommandResult({ status: 'failed', error: policy.error, provenance: 'refused_before_send' });
  return reportCommandResult(await executeCommandWithSystemPrecheck(deviceId, type, payload, { ...options, aiOrigin }));
}

export async function aiQueueCommandForExecution(
  auth: AiAuth,
  toolName: string,
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  options: Omit<Parameters<typeof queueCommandForExecution>[3] & object, 'aiOrigin' | 'requesterSession'> = {},
): Promise<QueueCommandForExecutionResult> {
  const aiOrigin = requireAiOrigin(auth, toolName);
  if (refuseRawNetworkIsolation(type, payload)) return { error: USE_NETWORK_ISOLATION_ROUTES };
  const policy = await checkAiRemoteToolsPolicy(deviceId, type);
  if (!policy.allowed) return { error: policy.error };
  return queueCommandForExecution(deviceId, type, payload, { ...options, aiOrigin, requesterSession: inOwnSession(auth) });
}

/**
 * The bare `queueCommand` lane. Distinct from `aiQueueCommandForExecution`,
 * which additionally resolves the offline policy and attempts a live push;
 * callers that only want the row written (a fan-out over many findings, where
 * per-device delivery is the reaper's problem) use this one.
 */
export async function aiQueueCommand(
  auth: AiAuth,
  toolName: string,
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  userId?: string,
  // #13202: `bitlockerSuspend` is server-only (the restart decision sets it in
  // prepareDeviceCommand) and `preread` belongs to the script dispatch core
  // (#15416), so this lane neither types nor forwards them.
  options: Omit<Parameters<typeof queueCommand>[4] & object, 'aiOrigin' | 'bitlockerSuspend' | 'preread'> = {},
): Promise<QueuedCommand> {
  const aiOrigin = requireAiOrigin(auth, toolName);
  if (refuseRawNetworkIsolation(type, payload)) throw new RawNetworkIsolationCommandError(toolName);
  await assertAiRemoteToolsAllowed(deviceId, type);
  const { preread: _preread, bitlockerSuspend: _serverOnly, ...forwarded } = options as typeof options & {
    preread?: unknown; bitlockerSuspend?: unknown;
  };
  return queueCommand(deviceId, type, payload, userId, { ...forwarded, aiOrigin });
}

/** `dispatchDeviceCommand`'s result, plus the remote-tools policy refusal. */
export type AiDispatchDeviceCommandResult =
  | DispatchDeviceCommandResult
  | { ok: false; code: typeof REMOTE_TOOLS_DISABLED_BY_POLICY | typeof USE_NETWORK_ISOLATION_ROUTES; error: string };

export async function aiDispatchDeviceCommand(
  auth: AiAuth,
  toolName: string,
  // #13203: `bitLockerChoice` is an operator's console decision, so this lane
  // neither types nor forwards it.
  input: Omit<DispatchDeviceCommandInput, 'aiOrigin' | 'bitLockerChoice' | 'requesterSession'>,
): Promise<AiDispatchDeviceCommandResult> {
  const aiOrigin = requireAiOrigin(auth, toolName);
  if (refuseRawNetworkIsolation(input.type, input.payload)) {
    return { ok: false, code: USE_NETWORK_ISOLATION_ROUTES, error: USE_NETWORK_ISOLATION_ROUTES };
  }
  const policy = await checkAiRemoteToolsPolicy(input.deviceId, input.type);
  if (!policy.allowed) return { ok: false, code: REMOTE_TOOLS_DISABLED_BY_POLICY, error: policy.error };
  const { bitLockerChoice: _operatorOnly, ...forwarded } = input as typeof input & { bitLockerChoice?: unknown };
  return dispatchDeviceCommand({ ...forwarded, aiOrigin, requesterSession: inOwnSession(auth) });
}

export async function aiDispatchScriptToDevice(
  auth: AiAuth & Partial<Pick<AuthContext, 'user'>>,
  toolName: string,
  input: Omit<DispatchScriptInput, 'aiOrigin' | 'principalActorId'>,
): Promise<DispatchScriptResult> {
  const aiOrigin = requireAiOrigin(auth, toolName);
  // Remote-tools policy: NOT applied. This lane can only dispatch a `script`
  // command (it has no `type` input), which the /system-tools routes do not
  // gate either -- scripts have their own permission and approval model.
  // #5022 W01: `ai.script.executed` takes its actor from the authenticated
  // PRINCIPAL. For an autonomous run that principal is the agent, whose id is
  // an `ai_agents.id` -- legal in `audit_logs.actor_id` (no FK to `users`),
  // unlike `device_commands.created_by`. Supplied here rather than at every
  // call site so a caller cannot get the pairing wrong.
  const principalActorId = aiOrigin.kind === 'ai_agent' ? (auth.user?.id ?? null) : null;
  return dispatchScriptToDevice({ ...input, aiOrigin, principalActorId });
}

/**
 * Transaction-scoped variant. Takes the origin POSITIONALLY rather than an
 * AuthContext: the callers on this lane (peripheral policy reconciliation) run
 * under a caller-owned transaction and thread an optional origin down from a
 * job or a tool, not a live request context.
 */
export async function aiInsertQueuedCommandInTransaction(
  origin: AiOriginRef,
  tx: CommandQueueTx,
  input: Omit<QueuedCommandInput, 'aiOrigin'>,
  options: {
    /**
     * #12956 W03b (plan B6): a remote-tools decision the caller already
     * resolved UNCACHED on this same transaction
     * (`checkAiRemoteToolsPolicyUncached`). When given it is enforced in place
     * of the cache-backed `assertAiRemoteToolsAllowed` lookup; a refusal still
     * throws `RemoteToolsDisabledByPolicyError` before any insert. Every other
     * caller passes nothing and keeps today's check.
     */
    remoteToolsDecision?: AiRemoteToolsDecision;
  } = {},
): Promise<QueuedCommand> {
  // Joins the caller's transaction context (the lookup is a plain read); only
  // remote-tools command types reach the database at all.
  if (refuseRawNetworkIsolation(input.type, input.payload)) throw new RawNetworkIsolationCommandError(origin.kind);
  if (options.remoteToolsDecision) {
    if (!options.remoteToolsDecision.allowed) {
      throw new RemoteToolsDisabledByPolicyError(input.deviceId, input.type, options.remoteToolsDecision.reason);
    }
  } else {
    await assertAiRemoteToolsAllowed(input.deviceId, input.type);
  }
  return insertQueuedCommandInTransaction(tx, { ...input, aiOrigin: origin });
}
