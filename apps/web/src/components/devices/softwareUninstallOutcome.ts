// Outcome of a device-page software uninstall, derived from the stored
// device_commands row (status + result.error). Read through the existing
// GET /devices/:id/commands endpoints; nothing here talks to the agent.

export type UninstallOutcome = {
  commandId: string;
  state: 'running' | 'succeeded' | 'failed';
  /** Raw stored agent error. Render as text only. */
  error?: string;
  /** Locale key (under deviceSoftwareInventory.failureHints) for a plain-language line. */
  hintKey?: string;
};

const FAILED_STATUSES = new Set(['failed', 'cancelled', 'timeout', 'expired']);

/** Give up polling a command that never reaches a terminal state (server timeout is 30 min). */
export const UNINSTALL_POLL_MAX_MS = 35 * 60 * 1000;

/** Outcome used when the stored command can no longer be read. */
export function unreadableOutcome(commandId: string): UninstallOutcome {
  return { commandId, state: 'failed' };
}

// Name+version is the only identity the API stores for an uninstall, so two
// inventory rows with the same name and version share one outcome.
export function uninstallKey(name: string, version: string): string {
  return `${name}\u0001${version}`;
}

export function failureHintKey(error: string | undefined, status: string): string | undefined {
  const text = (error ?? '').toLowerCase();
  if (status === 'timeout' || /timed out|deadline exceeded/.test(text)) return 'timeout';
  if (/refusing to guess silent/.test(text)) return 'noSilentMode';
  if (/(exit code|exited with|msiexec)\D{0,20}1618\b/.test(text)) return 'anotherInstall';
  if (/(exit code|exited with|msiexec)\D{0,20}1602\b/.test(text)) return 'cancelledOrInUse';
  if (/no machine-wide|per-user|not found in (the )?(machine|registry)/.test(text)) return 'perUser';
  return undefined;
}

/** Map a stored command row to an outcome, or null when it has no usable status. */
export function outcomeFromCommand(command: unknown): UninstallOutcome | null {
  if (!command || typeof command !== 'object') return null;
  const row = command as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id : '';
  const status = typeof row.status === 'string' ? row.status : '';
  if (!id || !status) return null;
  if (status === 'pending' || status === 'sent') return { commandId: id, state: 'running' };
  const result = row.result && typeof row.result === 'object' ? (row.result as Record<string, unknown>) : null;
  const resultFailed = result?.status === 'failed';
  if (status === 'completed' && !resultFailed) return { commandId: id, state: 'succeeded' };
  if (status === 'completed' || FAILED_STATUSES.has(status)) {
    const error = typeof result?.error === 'string' && result.error ? result.error : undefined;
    return { commandId: id, state: 'failed', error, hintKey: failureHintKey(error, status) };
  }
  return null;
}
