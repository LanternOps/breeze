/**
 * #12956 W02 Task 6 (R2, R3; plan D4, wave map C7 "Disposition") — whether a
 * Wisp attempt's command was sent, from typed evidence.
 *
 * Pure and synchronous: no database, no clock, no model-facing text. The
 * release worker and the stale-executing reaper hand it what they KNOW
 * happened, and write its answer to `action_intents.wisp_dispatch` in the same
 * statement that moves the row out of `executing`.
 *
 * The rules:
 * - `not_dispatched` needs affirmative evidence that nothing left the server:
 *   a stop before the tool ran, or a device-command report of
 *   `refused_before_send` / `no_row`.
 * - `dispatched` needs an accepted agent result (`agent_result`): `completed`,
 *   or `failed` (adverse), whatever `device_commands.executed_at` says — that
 *   column is a reversible server reservation, never delivery evidence.
 * - Everything else that may have acted is `indeterminate`: `server_outcome`,
 *   a `timeout` status, no report, a thrown tool, a secret-guard failure, any
 *   other tool's returned error, `execution_lost`. (An agent that reports
 *   `timeout` is stored as `failed` at ingest, so it arrives as an accepted
 *   agent failure: `dispatched`, adverse.)
 *
 * Whenever the call reported a device command (the handler or the shared
 * command path, deviceCommandReports.ts), the report also decides the terminal
 * status, whatever the tool: `agent_result` + `completed` → `completed`,
 * anything else → `failed` with `tool_returned_error`. The returned-error
 * heuristic over the tool's string (`isReturnedToolError`) never moves that
 * decision: a failed result carrying only `stderr`, an oversized failure and a
 * result replaced by artifact capture all read correctly from the report.
 *
 * A device tool a Wisp proposal may carry returned with NO report:
 * - a tool that sends a device command and waits for its answer in the call
 *   (`WISP_DEVICE_COMMAND_AWAITING_TOOLS`) is `failed`/`indeterminate`, never
 *   `completed`: it may have sent a command whose answer nobody heard;
 * - a tool that queues work and returns without waiting
 *   (`WISP_DEVICE_WORK_QUEUEING_TOOLS`) is `completed`/`indeterminate` when it
 *   returned no error (the work was accepted; nobody has heard what the
 *   device did), and `failed`/`indeterminate` when it returned one. One that
 *   scheduled nothing reports `refused_before_send` instead (#13017).
 */
import type { WispDispatchDisposition } from '@breeze/shared';
import type { DeviceCommandReport } from '../commandQueue';

/**
 * The device tools a Wisp proposal may scope to a device
 * (`DEVICE_COMPLETE_TARGET_TOOLS`) come in two kinds, and each is in exactly
 * one (`wispDisposition.registry.contract.test.ts`):
 *
 * Tools that send a device command and wait for its answer inside the call.
 * One that returned with no report is `failed`/`indeterminate`: it can have
 * sent a command whose outcome nobody heard, so it is never `completed`.
 */
export const WISP_DEVICE_COMMAND_AWAITING_TOOLS: ReadonlySet<string> = new Set([
  'execute_command',
  'manage_services',
  'run_script',
]);

/**
 * Tools that queue work on the device and return without waiting for it
 * (`remediate_vulnerability` queues `install_patches` commands through
 * `queueCommandForExecution` and never reads an answer). One that returned
 * without an error is `completed`/`indeterminate` (the work was accepted and
 * nobody has heard what the device did), so it is never adverse; one that
 * returned an error with no report is `failed`/`indeterminate`.
 * `remediate_vulnerability` that scheduled nothing (every finding skipped
 * before a command row existed) reports `refused_before_send`, so it is
 * `failed`/`not_dispatched` (#13017).
 */
export const WISP_DEVICE_WORK_QUEUEING_TOOLS: ReadonlySet<string> = new Set([
  'remediate_vulnerability',
]);

/** What the release worker or reaper knows about how the attempt ended. */
export type WispDispositionEvidence =
  /** A stop before the tool ran (revalidation, digest, session, connection, ceiling, release authority, ledgers). */
  | { kind: 'not_run' }
  /** The tool threw: it ran, or may have run. */
  | { kind: 'tool_threw' }
  /** The plaintext-secret guard tripped after the tool ran. */
  | { kind: 'secret_guard_failed' }
  /** The stale-executing reaper gave up on the attempt. */
  | { kind: 'execution_lost' }
  /**
   * The tool returned. `report` stands for every device-command report the
   * call made (null when it made none; `mergeDeviceCommandReports`);
   * `returnedError` is the worker's returned-error classification of the
   * string, used ONLY when there is no report and the tool cannot send a
   * device command.
   */
  | { kind: 'tool_returned'; toolName: string; report: DeviceCommandReport | null; returnedError: boolean };

export type WispDispositionDecision =
  | { disposition: WispDispatchDisposition }
  | { disposition: WispDispatchDisposition; status: 'completed' }
  | { disposition: WispDispatchDisposition; status: 'failed'; errorCode: 'tool_returned_error' };

const failed = (disposition: WispDispatchDisposition): WispDispositionDecision =>
  ({ disposition, status: 'failed', errorCode: 'tool_returned_error' });

export function classifyWispDisposition(evidence: WispDispositionEvidence): WispDispositionDecision {
  switch (evidence.kind) {
    case 'not_run':
      return { disposition: 'not_dispatched' };
    case 'tool_threw':
    case 'secret_guard_failed':
    case 'execution_lost':
      return { disposition: 'indeterminate' };
    case 'tool_returned': {
      const report = evidence.report;
      if (!report) {
        if (WISP_DEVICE_COMMAND_AWAITING_TOOLS.has(evidence.toolName)) return failed('indeterminate');
        if (WISP_DEVICE_WORK_QUEUEING_TOOLS.has(evidence.toolName)) {
          return evidence.returnedError ? failed('indeterminate') : { disposition: 'indeterminate', status: 'completed' };
        }
        return evidence.returnedError ? failed('indeterminate') : { disposition: 'dispatched', status: 'completed' };
      }
      switch (report.provenance) {
        case 'refused_before_send':
        case 'no_row':
          return failed('not_dispatched');
        case 'agent_result':
          if (report.status === 'completed') return { disposition: 'dispatched', status: 'completed' };
          if (report.status === 'failed') return failed('dispatched');
          return failed('indeterminate');
        case 'server_outcome':
        default:
          return failed('indeterminate');
      }
    }
  }
}
