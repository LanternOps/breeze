const PATH = '/remote/desktop/';

/**
 * The address of the browser desktop page. It names the device and, for a host
 * with several Windows sessions, the chosen one. Both are identifiers; nothing
 * that opens a session may ever go in here.
 */
export function buildBrowserDesktopUrl(deviceId: string, opts: { targetSessionId?: number } = {}): string {
  const fragment = opts.targetSessionId === undefined ? '' : `#ws=${opts.targetSessionId}`;
  return `${PATH}${encodeURIComponent(deviceId)}${fragment}`;
}

/** Reads the fragment of that address. Unknown keys and anything but a session number are ignored. */
export function parseBrowserDesktopFragment(hash: string): { targetSessionId?: number } {
  const value = new URLSearchParams(hash.replace(/^#/, '')).get('ws') ?? '';
  const targetSessionId = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(targetSessionId) ? { targetSessionId } : {};
}
