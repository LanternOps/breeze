import { fetchWithAuth } from '@/stores/auth';
import type { AutomationRun, DeviceCommandResult, DeviceRunResult, DeviceScriptResult } from './AutomationRunHistory';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isRunTriggerKind(value: unknown): value is NonNullable<AutomationRun['triggerKind']> {
  return value === 'schedule' || value === 'event' || value === 'webhook' || value === 'manual';
}

/** One run of either run list (`/automations/:id/runs` or a policy's `automation-runs`). */
export function toRunHistoryRun(raw: unknown, automation: { id: string; name: string }): AutomationRun {
  const run = isPlainRecord(raw) ? raw : {};

  const status = asString(run.status) === 'completed'
    ? 'success'
    : ((asString(run.status) ?? 'running') as AutomationRun['status']);

  const triggeredByRaw = asString(run.triggeredBy) ?? 'manual';
  const triggerKind = triggeredByRaw.split(':')[0] ?? triggeredByRaw;
  const triggeredBy = (triggerKind === 'config-policy-event' ? 'event' : triggerKind) as AutomationRun['triggeredBy'];

  const logLines = Array.isArray(run.logs)
    ? run.logs
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (isPlainRecord(entry)) {
          const message = asString(entry.message);
          if (!message) return null;
          const level = asString(entry.level) ?? 'info';
          return `[${level}] ${message}`;
        }
        return null;
      })
      .filter((value): value is string => Boolean(value))
    : [];

  const devicesTotal = Number(run.devicesTargeted ?? 0);
  const devicesSuccess = Number(run.devicesSucceeded ?? 0);
  const devicesFailed = Number(run.devicesFailed ?? 0);
  const devicesCancelled = Number(run.devicesCancelled ?? 0);
  // The API stores no skipped count. In a completed or partial run a targeted device
  // in no other count was skipped, or was deleted before the run started (#15407).
  // A failed run says nothing about
  // the rest: it may have been closed before its devices were counted or started.
  const devicesSkipped = status === 'success' || status === 'partial'
    ? Math.max(0, devicesTotal - devicesSuccess - devicesFailed - devicesCancelled)
    : 0;

  return {
    id: asString(run.id) ?? '',
    automationId: automation.id,
    automationName: automation.name,
    triggeredBy,
    startedAt: asString(run.startedAt) ?? new Date().toISOString(),
    completedAt: asString(run.completedAt),
    status,
    devicesTotal,
    devicesSuccess,
    devicesFailed,
    devicesSkipped,
    devicesCancelled,
    skipReason: asString(run.skipReason),
    triggerKind: isRunTriggerKind(run.triggerKind) ? run.triggerKind : null,
    triggerKey: asString(run.triggerKey) ?? null,
    devicesNotAdmitted: typeof run.devicesNotAdmitted === 'number' ? run.devicesNotAdmitted : undefined,
    itemName: asString(run.itemName),
    deviceResults: [],
    logs: logLines
  };
}

const DEVICE_RESULT_STATUSES = ['pending', 'running', 'success', 'failed', 'skipped', 'cancelled'] as const;

/** Parse the per-device script executions a run queued (#3162). */
function toDeviceScriptResults(raw: unknown): DeviceScriptResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw
    .map((entry): DeviceScriptResult | null => {
      if (!isPlainRecord(entry)) return null;
      const executionId = asString(entry.executionId);
      const scriptId = asString(entry.scriptId);
      if (!executionId || !scriptId) return null;
      return {
        executionId,
        scriptId,
        scriptName: asString(entry.scriptName),
        status: asString(entry.status) ?? 'pending',
        exitCode: typeof entry.exitCode === 'number' ? entry.exitCode : undefined,
        stdout: asString(entry.stdout),
        stdoutTruncated: entry.stdoutTruncated === true,
        stderr: asString(entry.stderr),
        stderrTruncated: entry.stderrTruncated === true,
        error: asString(entry.error),
      };
    })
    .filter((entry): entry is DeviceScriptResult => entry !== null);
  // Dropping every row silently would render identically to "this run queued no
  // scripts", hiding a backend contract break (renamed field, null scriptId)
  // behind an empty panel. Say so.
  if (raw.length > 0 && parsed.length === 0) {
    console.warn(
      `[automationRunData] discarded all ${raw.length} script result(s) for a device — unexpected payload shape`,
    );
  }
  return parsed.length > 0 ? parsed : undefined;
}

/** Parse the per-device execute_command results a run produced (#3188). */
export function toDeviceCommandResults(raw: unknown): DeviceCommandResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw
    .map((entry): DeviceCommandResult | null => {
      if (!isPlainRecord(entry)) return null;
      if (typeof entry.actionIndex !== 'number') return null;
      return {
        actionIndex: entry.actionIndex,
        status: asString(entry.status) ?? 'pending',
        output: asString(entry.output),
        outputTruncated: entry.outputTruncated === true,
        error: asString(entry.error),
        errorTruncated: entry.errorTruncated === true,
        message: asString(entry.message),
      };
    })
    .filter((entry): entry is DeviceCommandResult => entry !== null);
  if (raw.length > 0 && parsed.length === 0) {
    console.warn(
      `[automationRunData] discarded all ${raw.length} command result(s) for a device — unexpected payload shape`,
    );
  }
  return parsed.length > 0 ? parsed : undefined;
}

function toDeviceRunResult(raw: unknown): DeviceRunResult | null {
  if (!isPlainRecord(raw)) return null;
  const deviceId = asString(raw.deviceId);
  if (!deviceId) return null;
  const statusRaw = asString(raw.status) ?? 'pending';
  const status = (DEVICE_RESULT_STATUSES as readonly string[]).includes(statusRaw)
    ? (statusRaw as DeviceRunResult['status'])
    : 'pending';
  const duration = typeof raw.duration === 'number' ? raw.duration : undefined;
  return {
    deviceId,
    deviceName: asString(raw.deviceName) ?? deviceId,
    status,
    startedAt: asString(raw.startedAt),
    completedAt: asString(raw.completedAt),
    duration,
    output: asString(raw.output),
    error: asString(raw.error),
    scriptResults: toDeviceScriptResults(raw.scriptResults),
    commandResults: toDeviceCommandResults(raw.commandResults),
  };
}

/** A run's per-device breakdown; null when it could not be loaded. */
export async function fetchRunDetail(runId: string) {
  try {
    const response = await fetchWithAuth(`/automations/runs/${runId}`);
    if (!response.ok) return null;
    const data = await response.json();
    const deviceResults = Array.isArray(data.deviceResults)
      ? data.deviceResults
        .map(toDeviceRunResult)
        .filter((r: DeviceRunResult | null): r is DeviceRunResult => r !== null)
      : [];
    const logs = Array.isArray(data.logs)
      ? data.logs.filter((l: unknown): l is string => typeof l === 'string')
      : undefined;
    return { deviceResults, logs };
  } catch {
    return null;
  }
}
