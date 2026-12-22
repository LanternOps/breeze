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

/**
 * The hostname to show under or beside `shown`, the name on screen: null when
 * there is none, or when it is the name on screen. Both device cells
 * (`DeviceCell` and `deviceNameCell`) take their second line from here.
 */
export function deviceSecondaryHostname(shown: string, hostname: string | null | undefined): string | null {
  const host = hostname?.trim();
  return host && host !== shown.trim() ? host : null;
}
