/**
 * The name a table shows for a device: its display name, else its hostname,
 * else `fallback` (a row whose device is gone keeps the snapshot it carries).
 * The device list's own cell (`deviceNameCell`) applies the same rule.
 */
export function deviceDisplayLabel(
  displayName: string | null | undefined,
  hostname: string | null | undefined,
  fallback = '',
): string {
  return displayName?.trim() || hostname?.trim() || fallback;
}
