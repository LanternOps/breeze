import type { CommandResult } from './commandQueue';

/**
 * What the assistant sees of a device's service list.
 *
 * Listing services runs without an approval card (aiGuardrails.ts
 * TIER2_READONLY_ACTIONS), so the answer is a fixed set of fields: what a
 * service is, whether it runs, how it starts and as whom. A field a later agent
 * adds stays out until it is added here, and an answer of any other shape is
 * not passed on. The console's own services page is not affected.
 */
export const LIST_SERVICES_COMMAND = 'list_services';

const SERVICE_FIELDS = ['name', 'displayName', 'status', 'startupType', 'account', 'description'] as const;
const PAGE_FIELDS = ['total', 'page', 'limit', 'totalPages', 'truncated'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function pick(from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));
}

function listedServices(stdout: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.services)) return null;
  const services = parsed.services.filter(isRecord).map((service) => pick(service, SERVICE_FIELDS));
  return JSON.stringify({ services, ...pick(parsed, PAGE_FIELDS) });
}

/** The result of a `list_services` command with only the fields above. */
export function serviceListForAi(result: CommandResult): CommandResult {
  const { data: _data, stdout, ...rest } = result;
  if (!stdout) return rest;
  const listed = listedServices(stdout);
  return listed !== null
    ? { ...rest, stdout: listed }
    : { ...rest, error: rest.error ?? 'The service list the device returned could not be read, so it is not shown.' };
}
