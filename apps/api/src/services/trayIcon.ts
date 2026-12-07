import { createHash } from 'node:crypto';
import { TRAY_ICON_MAX_BYTES, TRAY_ICON_MAX_SIDE, TRAY_ICON_MIN_SIDE } from '@breeze/shared/promptHost';
import { pngDimensions } from './pngDimensions';

export { TRAY_ICON_MAX_BYTES, TRAY_ICON_MAX_SIDE, TRAY_ICON_MIN_SIDE };
type TrayIconValidation =
  | { ok: true; bytes: Buffer; sha256: string; side: number }
  | { ok: false; code: 'not_png' | 'not_square' | 'too_small' | 'too_large' };

const DATA_URL_HEADER = /^data:(?:image\/png|application\/octet-stream)?;base64,/i;

export function validateTrayIconDataUrl(value: string): TrayIconValidation {
  const header = DATA_URL_HEADER.exec(value);
  if (!header) return { ok: false, code: 'not_png' };
  if (value.length - header[0].length > 4 * Math.ceil(TRAY_ICON_MAX_BYTES / 3)) {
    return { ok: false, code: 'too_large' };
  }
  const payload = value.slice(header[0].length);
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length > TRAY_ICON_MAX_BYTES) return { ok: false, code: 'too_large' };
  // A canonical upload has a complete IHDR (33 bytes including CRC).
  if (bytes.length < 33 || bytes.toString('base64') !== payload) return { ok: false, code: 'not_png' };
  const dims = pngDimensions(bytes);
  // PNG dimensions are positive 31-bit integers. Check both axes before classifying the shape.
  if (!dims || dims.width === 0 || dims.height === 0 || dims.width > 0x7fffffff || dims.height > 0x7fffffff) {
    return { ok: false, code: 'not_png' };
  }
  if (dims.width > TRAY_ICON_MAX_SIDE || dims.height > TRAY_ICON_MAX_SIDE) return { ok: false, code: 'too_large' };
  if (dims.width !== dims.height) return { ok: false, code: 'not_square' };
  if (dims.width < TRAY_ICON_MIN_SIDE) return { ok: false, code: 'too_small' };
  return { ok: true, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), side: dims.width };
}

/** Partner settings are JSONB and the system partner write also accepts free-form settings. */
export function readPartnerTrayIcon(settings: unknown): TrayIconValidation | null {
  const value = (settings as { branding?: { trayIconUrl?: unknown } } | null)?.branding?.trayIconUrl;
  if (value == null || value === '') return null;
  return typeof value === 'string' ? validateTrayIconDataUrl(value) : { ok: false, code: 'not_png' };
}
