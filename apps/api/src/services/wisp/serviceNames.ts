/**
 * Wisp W02 (#12956, R6; review A1, A3) — the service name a device is sent,
 * and the `execute_command` service payload. Pure and import-free, so a tool
 * handler (`aiToolsScripts.ts`) and the effect identity (`effectIdentity.ts`,
 * which re-exports these) share one definition without an import cycle.
 */

/**
 * How two service names on one device compare, and what the agent is sent.
 * - `case_insensitive` (Windows): trimmed, compared lower-cased.
 * - `systemd_unit` (Linux): trimmed, one trailing `.service` removed (the
 *   agent's systemd control appends `.service` to the name it is sent), and
 *   compared exactly.
 * - `exact` (macOS, or no device row): trimmed, compared exactly.
 */
export type WispNameRule = 'case_insensitive' | 'systemd_unit' | 'exact';

/**
 * systemd unit suffixes other than `.service`. The agent's systemd control
 * appends `.service` to the name it is sent, so a name ending in one of these
 * would act on a different unit (`backup.timer` → `backup.timer.service`).
 */
export const WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES: readonly string[] = Object.freeze([
  '.socket', '.timer', '.mount', '.target', '.path', '.slice', '.scope', '.device', '.swap', '.automount',
]);

/**
 * The service-name rule for a device's OS. Windows service names are
 * case-insensitive; Linux unit names and macOS labels are case-sensitive.
 * A missing device row (`null`) takes the exact rule: two names that might be
 * two services are never merged into one effect, and no suffix is removed.
 */
export function wispServiceNameRule(osType: 'windows' | 'macos' | 'linux' | null): WispNameRule {
  if (osType === 'windows') return 'case_insensitive';
  return osType === 'linux' ? 'systemd_unit' : 'exact';
}

/**
 * The service name the agent is sent for a name under a rule, and the name
 * the release check and the watch read: trimmed; under `systemd_unit` one
 * trailing `.service` is removed. Not lower-cased: Windows compares
 * names case-insensitively, but the name sent keeps the caller's spelling.
 *
 * `{ ok: false }` when the name cannot be sent as the service it names: under
 * `systemd_unit` a name ending in another unit suffix
 * ({@link WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES}), or a name that is empty
 * once trimmed (and the suffix removed).
 */
export function wispServiceDispatchName(
  name: string,
  rule: WispNameRule,
): { ok: true; name: string } | { ok: false; reason: 'unsupported_unit' | 'empty' } {
  let out = name.trim();
  if (rule === 'systemd_unit') {
    if (out.endsWith('.service')) {
      out = out.slice(0, -'.service'.length);
    } else if (WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES.some((suffix) => out.endsWith(suffix))) {
      return { ok: false, reason: 'unsupported_unit' };
    }
  }
  return out.length > 0 ? { ok: true, name: out } : { ok: false, reason: 'empty' };
}

/**
 * The service-control payload `execute_command` dispatches: for
 * `start_service`, `stop_service` and `restart_service` the agent reads only
 * `payload.name`, so a `serviceName` alias is folded into it (`name` wins
 * when both are given). Every other command's payload is returned as given.
 * The handler dispatches this, and the effect identity keys it, so the two
 * spellings of one call are one effect.
 */
export function executeCommandDispatchPayload(
  commandType: unknown,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...payload };
  if (
    (commandType === 'start_service' || commandType === 'stop_service' || commandType === 'restart_service')
    && out.serviceName !== undefined
  ) {
    if (out.name === undefined) out.name = out.serviceName;
    delete out.serviceName;
  }
  return out;
}
