/**
 * #12956 W02 (R2, R3; wave map C7 "Disposition") — the device-command reports
 * a tool call makes, taken from the shared command path rather than from each
 * tool handler.
 *
 * The intent release worker hands `executeTool` a report callback for a Wisp
 * attempt (`ExecuteToolOptions.reportDeviceCommand`). `executeTool` runs the
 * core handler inside {@link withDeviceCommandReports}, and the command path
 * reports every outcome it hands back while that scope is open:
 *  - `waitForCommandResult` (`commandQueue.ts`) — every row it observed, so a
 *    tool that dispatches and then waits (`run_script`, and `executeCommand`
 *    itself) reports the agent's answer;
 *  - `aiExecuteCommand` / `aiExecuteCommandWithSystemPrecheck`
 *    (`aiDispatch.ts`) — every `CommandResult`, including the refusals that
 *    return before a row exists.
 * A handler therefore cannot forget to report a command it sent through these.
 * With no scope open (every caller other than a Wisp release) nothing happens.
 *
 * Leaf module: types only from `commandQueue.ts`, so the command queue can
 * import it without a cycle.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CommandResult, DeviceCommandReport } from './commandQueue';

type ReportFn = (report: DeviceCommandReport) => void;

const scope = new AsyncLocalStorage<ReportFn>();

/** Runs `fn` with `report` receiving every device-command report made inside it; `undefined` → `fn` as is. */
export function withDeviceCommandReports<T>(report: ReportFn | undefined, fn: () => T): T {
  return report ? scope.run(report, fn) : fn();
}

/** Hands `report` to the open scope's callback, if any. */
export function reportDeviceCommand(report: DeviceCommandReport): void {
  scope.getStore()?.(report);
}

/**
 * The report for a `CommandResult`: its provenance (a result without one
 * cannot prove anything was or was not sent → `server_outcome`), the agent's
 * own status when there is one (a parked row's stored status is the server's
 * marker), and its command id.
 */
export function deviceCommandReportOf(result: CommandResult): DeviceCommandReport {
  return {
    provenance: result.provenance ?? 'server_outcome',
    status: result.agentStatus ?? result.status,
    ...(result.commandId ? { commandId: result.commandId } : {}),
  };
}

/** Reports a `CommandResult` to the open scope, and returns it unchanged. */
export function reportCommandResult<T extends CommandResult>(result: T): T {
  if (scope.getStore()) reportDeviceCommand(deviceCommandReportOf(result));
  return result;
}

type Outcome = 'completed' | 'adverse' | 'indeterminate' | 'not_sent';

function outcomeOf(report: DeviceCommandReport): Outcome {
  switch (report.provenance) {
    case 'no_row':
    case 'refused_before_send':
      return 'not_sent';
    case 'agent_result':
      if (report.status === 'completed') return 'completed';
      return report.status === 'failed' ? 'adverse' : 'indeterminate';
    default:
      return 'indeterminate';
  }
}

/**
 * One report standing for everything a call reported, so the release worker
 * keeps a single `DeviceCommandReport` (`classifyWispDisposition` reads one):
 *  - a later report for the same command replaces the earlier one (the
 *    command path reports a row while waiting and again with the final
 *    result; the last is the most complete);
 *  - across different commands the worst outcome stands: an agent failure
 *    (adverse) over anything ambiguous, ambiguous over a completion, and a
 *    completion beside a command never sent is ambiguous (not every command
 *    the call made ran), never a completion.
 */
export function mergeDeviceCommandReports(
  prev: DeviceCommandReport | null,
  next: DeviceCommandReport,
): DeviceCommandReport {
  if (!prev) return next;
  if (prev.commandId !== undefined && prev.commandId === next.commandId) return next;
  const a = outcomeOf(prev);
  const b = outcomeOf(next);
  if (a === b) return next;
  if (a === 'adverse') return prev;
  if (b === 'adverse') return next;
  if (a === 'indeterminate') return prev;
  if (b === 'indeterminate') return next;
  // One completion and one command never sent: something ran, not everything did.
  return { provenance: 'server_outcome', status: 'failed' };
}
