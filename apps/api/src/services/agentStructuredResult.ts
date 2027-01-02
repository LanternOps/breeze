/**
 * The structured result of an agent command, by the agent's own rule.
 *
 * Over the websocket the agent adds `result` to what it sends: the structured
 * result its handler built, or else its own output parsed as JSON
 * (agent/internal/heartbeat/heartbeat.go, toWSCommandResult). Over HTTP it
 * posts only what its handler built, so for a handler that writes JSON to its
 * output `result` is missing. The HTTP result route restores it here, and the
 * shared handlers read the same thing on both transports.
 */

/**
 * The commands whose handler reads `result` and whose agent side sends only
 * output. Every other type is left out on purpose: its handler reads the
 * output itself, or gives `result` a meaning of its own (a script's JSON
 * output is the script's, not a result).
 */
export const STRUCTURED_RESULT_COMMAND_TYPES: ReadonlySet<string> = new Set([
  'mssql_backup',
  'hyperv_backup',
  'network_discovery',
  'network_discovery_guarded',
  'snmp_poll',
  // The outcome of the stop: without it a proven stop reads as unconfirmed.
  'script_cancel',
]);

/**
 * An explicit result wins; otherwise the output, when the command reported no
 * error and the output is JSON. Decoded once, like the agent does: the output
 * of an older agent that encodes it twice is a string here and there alike.
 */
export function structuredAgentResult(data: { result?: unknown; stdout?: string; error?: string }): unknown {
  if (data.result !== undefined && data.result !== null) return data.result;
  if (data.error || !data.stdout) return undefined;
  try {
    return JSON.parse(data.stdout) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `data` with its structured result filled in from `stdout` (already redacted), for the types above. */
export function withStructuredAgentResult<T extends { status?: string; result?: unknown; error?: string; stdout?: string }>(
  commandType: string,
  data: T,
  stdout: string | undefined,
): T {
  if (!STRUCTURED_RESULT_COMMAND_TYPES.has(commandType)) return data;
  const result = structuredAgentResult({ result: data.result, error: data.error, stdout });
  return result === undefined || result === data.result ? data : { ...data, result };
}
