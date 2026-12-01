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
 *   an agent `timeout`, no report, a thrown tool, a secret-guard failure, any
 *   other tool's returned error, `execution_lost`.
 *
 * For a tool that reports its device command (`manage_services`), the report
 * also decides the terminal status: `agent_result` + `completed` → `completed`,
 * anything else → `failed` with `tool_returned_error`. The returned-error
 * heuristic over the tool's string (`isReturnedToolError`) never moves that
 * decision: a failed result carrying only `stderr`, an oversized failure and a
 * result replaced by artifact capture all read correctly from the report.
 */
import type { WispDispatchDisposition } from '@breeze/shared';
import type { DeviceCommandReport } from '../commandQueue';

/**
 * Tools whose handler hands the release worker a `DeviceCommandReport` through
 * `reportDeviceCommand` on every path. For these, a returned call with no
 * report is `indeterminate`, and the report alone decides completed vs failed.
 */
export const WISP_DEVICE_COMMAND_REPORTING_TOOLS: ReadonlySet<string> = new Set(['manage_services']);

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
   * The tool returned. `report` is the last device-command report its handler
   * made (null when it made none); `returnedError` is the worker's returned-
   * error classification of the string, used ONLY for a tool that does not
   * report its device command.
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
      if (!WISP_DEVICE_COMMAND_REPORTING_TOOLS.has(evidence.toolName)) {
        return evidence.returnedError ? failed('indeterminate') : { disposition: 'dispatched', status: 'completed' };
      }
      const report = evidence.report;
      if (!report) return failed('indeterminate');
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
