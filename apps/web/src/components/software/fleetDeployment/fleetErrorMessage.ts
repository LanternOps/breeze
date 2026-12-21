import { ERROR_CODES } from '@breeze/shared';
import { i18n } from '@/lib/i18n';

/**
 * The message for a refused fleet request. The API sends the device count with a
 * too-many-devices refusal; the translated text needs it, so that code is built
 * here and every other code falls through to its `errors:` translation (which
 * `runAction` applies itself) or the server's text.
 */
export function fleetErrorMessage(code: string | undefined, body: unknown, fallback: string): string {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  if (code === ERROR_CODES.FLEET_DEPLOYMENT_TOO_MANY_DEVICES && typeof record.count === 'number') {
    return i18n.t('errors:FLEET_DEPLOYMENT_TOO_MANY_DEVICES', { count: record.count, max: MAX_FLEET_DEPLOYMENT_DEVICES });
  }
  if (code && i18n.exists(`errors:${code}`)) return i18n.t(/* i18n-dynamic */ `errors:${code}`);
  return typeof record.error === 'string' && record.error ? record.error : fallback;
}

/** The server's per-request limit (`MAX_FLEET_DEPLOYMENT_DEVICES`); the server enforces it and names the count. */
export const MAX_FLEET_DEPLOYMENT_DEVICES = 500;
