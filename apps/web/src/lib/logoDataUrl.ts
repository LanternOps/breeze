// Shared logo -> data URI encoder. Org/partner branding persists the logo inline
// (settings JSON, 400 KB cap) — there is no upload endpoint — so a picked file
// must be encoded to a data URI, never persisted as a session-local blob: URL.
export const MAX_LOGO_BYTES = 400_000;
export const LOGO_ACCEPT = 'image/png,image/jpeg,image/webp';

// Long-side pixel limits, largest first. Quote and report PDFs print the logo
// ~2.5in wide, so the first try keeps enough pixels to stay sharp in print
// (256px printed soft, ~100dpi). A detailed logo whose data URL would exceed
// MAX_LOGO_BYTES steps down rather than being rejected.
const LOGO_MAX_SIDES = [800, 512, 256];

function encodeLogo(img: HTMLImageElement, maxSide: number): string {
  let { width, height } = img;
  if (width > maxSide || height > maxSide) {
    const ratio = Math.min(maxSide / width, maxSide / height);
    width = Math.round(width * ratio);
    height = Math.round(height * ratio);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL('image/png');
}

// Below this long side a logo prints soft in report/quote/invoice headers (#12041).
export const PRINT_LOGO_MIN_LONG_SIDE = 600;

/** Natural pixel size of an image source; null when it cannot be measured. Never rejects. */
export function logoPixelSize(src: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(null);
      return;
    }
    try {
      const img = new Image();
      img.onload = () => {
        const { naturalWidth: width, naturalHeight: height } = img;
        resolve(width > 0 && height > 0 ? { width, height } : null);
      };
      img.onerror = () => resolve(null);
      img.src = src;
    } catch {
      resolve(null);
    }
  });
}

export function resizeToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      try {
        // Never upscale: a limit at or above the native size encodes once at
        // native size, and smaller limits only apply if that is too large.
        const longSide = Math.max(img.width, img.height);
        // A zero-size canvas encodes to the literal "data:,", which would pass
        // the size cap and persist as an unusable logo.
        if (!longSide) throw new Error('Image has no dimensions');
        const sides = [...new Set(LOGO_MAX_SIDES.map((max) => Math.min(max, longSide)))];
        let dataUrl = '';
        for (const side of sides) {
          dataUrl = encodeLogo(img, side);
          if (dataUrl.length <= MAX_LOGO_BYTES) break;
        }
        // Still over the cap at the smallest size: the caller shows the size error.
        resolve(dataUrl);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Invalid image file'));
    };
    img.src = objectUrl;
  });
}

// The partner's Assist tray icon (#13240 W03). The API and the agent take it
// only as a square PNG of 64-1,024 px per side and at most 64 KB
// (apps/api/src/services/trayIcon.ts), so it is saved byte for byte as
// uploaded: a canvas re-encode would change the bytes and could grow them
// past the cap.
export const TRAY_ICON_ACCEPT = 'image/png';
export const TRAY_ICON_MAX_BYTES = 65_536;
export const TRAY_ICON_MIN_SIDE = 64;
export const TRAY_ICON_MAX_SIDE = 1_024;

/** The API's 400 `code` values for a refused tray icon, and the browser's own. */
export const TRAY_ICON_ERROR_CODES = ['not_png', 'not_square', 'too_small', 'too_large'] as const;
export type TrayIconErrorCode = (typeof TRAY_ICON_ERROR_CODES)[number];

export function isTrayIconErrorCode(code: unknown): code is TrayIconErrorCode {
  return typeof code === 'string' && (TRAY_ICON_ERROR_CODES as readonly string[]).includes(code);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The same checks, in the same order, as the API: size, signature and IHDR, then the sides. */
export function checkTrayIconBytes(bytes: Uint8Array): TrayIconErrorCode | null {
  if (bytes.length > TRAY_ICON_MAX_BYTES) return 'too_large';
  // Signature (8) + IHDR length, type and data (21) + CRC (4).
  if (bytes.length < 33 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) return 'not_png';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return 'not_png';
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) return 'not_png';
  if (width > TRAY_ICON_MAX_SIDE || height > TRAY_ICON_MAX_SIDE) return 'too_large';
  if (width !== height) return 'not_square';
  if (width < TRAY_ICON_MIN_SIDE) return 'too_small';
  return null;
}

function readBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * A picked tray icon as a `data:image/png;base64,` URL of its exact bytes, or
 * the reason it is refused. Rejects only when the file cannot be read.
 */
export async function readTrayIconFile(
  file: File,
): Promise<{ ok: true; dataUrl: string } | { ok: false; code: TrayIconErrorCode }> {
  // The bytes decide, as on the API: the file's type may be empty or wrong.
  // Refused before reading: no need to load a large file to say it is large.
  if (file.size > TRAY_ICON_MAX_BYTES) return { ok: false, code: 'too_large' };
  const bytes = await readBytes(file);
  const code = checkTrayIconBytes(bytes);
  if (code) return { ok: false, code };
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return { ok: true, dataUrl: `data:image/png;base64,${btoa(binary)}` };
}
