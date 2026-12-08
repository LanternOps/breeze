import { getTauriInvoke } from '../lib/helperFetch';

/*
 * Capture screen for a request (#13495).
 *
 * One Rust command runs the whole capture through the operating system's own
 * dialog, where the person chooses what is captured, and answers with the
 * accepted image or a plain outcome. Nothing is sent to Rust: no path, no
 * option. The image then goes through the same preparation as a pasted one
 * (`ScreenshotPicker.offer`), so the preview, the fresh re-encode and the
 * limits are the ones every screenshot meets. Nothing is uploaded here.
 *
 * Privacy: no console line here carries image data.
 */

export type CaptureResult =
  | { outcome: 'image'; file: File }
  | { outcome: 'cancelled' | 'unavailable' | 'failed' | 'busy' };

const PLAIN = ['cancelled', 'unavailable', 'failed', 'busy'] as const;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Can this computer capture the screen from Assist? False on any doubt. */
export async function captureAvailable(): Promise<boolean> {
  const invoke = await getTauriInvoke();
  if (!invoke) return false;
  try {
    return (await invoke('capture_available')) === true;
  } catch {
    return false;
  }
}

function decode(data: string): Uint8Array<ArrayBuffer> | null {
  if (data.length % 4 !== 0 || !BASE64.test(data)) return null;
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Open the desktop's capture dialog and wait for the person's choice. */
export async function captureScreen(): Promise<CaptureResult> {
  const invoke = await getTauriInvoke();
  if (!invoke) return { outcome: 'unavailable' };
  let answer: unknown;
  try {
    answer = await invoke('capture_screen');
  } catch {
    return { outcome: 'failed' };
  }
  const a = (answer ?? {}) as { outcome?: unknown; dataBase64?: unknown; contentType?: unknown };
  if ((PLAIN as readonly unknown[]).includes(a.outcome)) return { outcome: a.outcome as (typeof PLAIN)[number] };
  if (a.outcome === 'image' && a.contentType === 'image/png' && typeof a.dataBase64 === 'string') {
    const bytes = decode(a.dataBase64);
    if (bytes && bytes.length > 0) {
      return { outcome: 'image', file: new File([bytes], 'screenshot.png', { type: 'image/png' }) };
    }
  }
  return { outcome: 'failed' };
}
