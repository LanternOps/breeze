/**
 * What the device did when its page was asked for, as `errorMessage` of a
 * tunnel session that is still open. The API writes them
 * (apps/api/src/routes/tunnelTargetFailure.ts).
 */
export const PROXY_TARGET_CODES = [
  'target_timeout',
  'target_refused',
  'target_unreachable',
  'target_tls_failed',
  'target_not_http',
  'target_response_timeout',
  'target_connection_closed',
] as const;
export type ProxyTargetCode = (typeof PROXY_TARGET_CODES)[number];

export function isProxyTargetCode(value: unknown): value is ProxyTargetCode {
  return (PROXY_TARGET_CODES as readonly unknown[]).includes(value);
}

/** Failures that belong to the port that was asked, so that another port may work. */
const OTHER_PORT_MAY_WORK: readonly ProxyTargetCode[] = ['target_timeout', 'target_refused', 'target_tls_failed', 'target_not_http'];

/** The other of the two standard web ports, when it is worth a try. */
export function otherWebPort(code: ProxyTargetCode, port: number): 80 | 443 | null {
  if (!OTHER_PORT_MAY_WORK.includes(code)) return null;
  if (port === 443) return 80;
  return port === 80 ? 443 : null;
}

/** POST /tunnels refused a target that no allowlist rule covers (apps/api/src/routes/tunnels.ts, which sends no code). */
export function isNotAllowlisted(error: unknown): boolean {
  const { status, message } = (error ?? {}) as { status?: number; message?: string };
  return status === 403 && /^Target not permitted by allowlist/.test(message ?? '');
}

/** `target` as the page shows it, on another port. */
export function targetOnPort(target: string, host: string, port: number, nextPort: number): string {
  const suffix = `:${port}`;
  if (target.endsWith(suffix)) return `${target.slice(0, -suffix.length)}:${nextPort}`;
  return `${host.includes(':') ? `[${host}]` : host}:${nextPort}`;
}
