// noVNC's own numbers (core/rfb.js): the text format and the notify action of the extended clipboard.
const FORMAT_TEXT = 1;
const ACTION_NOTIFY = 1 << 27;

/**
 * Whether `clipboardPasteFrom` hands this text over as it is. Without the
 * extended clipboard, noVNC sends Latin-1 and writes "?" for every other
 * character, without a word. It has no public way to ask what the remote side
 * announced; if these fields ever go, the answer is the careful one.
 */
export function clipboardCarries(rfb: unknown, text: string): boolean {
  const { _clipboardServerCapabilitiesFormats: formats, _clipboardServerCapabilitiesActions: actions } = rfb as {
    _clipboardServerCapabilitiesFormats?: Record<number, boolean>;
    _clipboardServerCapabilitiesActions?: Record<number, boolean>;
  };
  if (formats?.[FORMAT_TEXT] && actions?.[ACTION_NOTIFY]) return true;
  return [...text].every((character) => character.codePointAt(0)! <= 0xff);
}
