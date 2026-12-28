/**
 * The agent's reason for an uninstall that did not finish: which one the pages
 * explain in a short hint, and how a long one is shortened for storage without
 * losing it (#14839). The pages read the hint from the stored text, so both
 * use the same patterns.
 */
export type SoftwareRemovalReasonHint =
  | 'noSilentUninstaller'
  | 'accessDenied'
  | 'unsupported'
  | 'stillPresent'
  | 'timedOut'
  | 'notFound';

/** In order: the first that matches names the hint. */
const HINT_PATTERNS: ReadonlyArray<readonly [SoftwareRemovalReasonHint, RegExp]> = [
  ['noSilentUninstaller', /refusing to guess silent switches|no QuietUninstallString/i],
  ['stillPresent', /still present/i],
  ['accessDenied', /access is denied|access denied|permission denied|operation not permitted/i],
  ['unsupported', /\b(?:unsupported|not supported) on\b/i],
  ['timedOut', /timed out|\btimeout\b/i],
  ['notFound', /no installed package|no package found|could not find|not found/i],
];

function findHint(reason: string): { hint: SoftwareRemovalReasonHint; index: number } | null {
  for (const [hint, pattern] of HINT_PATTERNS) {
    const index = reason.search(pattern);
    if (index !== -1) return { hint, index };
  }
  return null;
}

/** The hint a reason gets, or null when it is not one the pages explain. */
export function softwareRemovalReasonHint(reason: string): SoftwareRemovalReasonHint | null {
  return findHint(reason)?.hint ?? null;
}

/**
 * `reason` in at most `max` characters, with the hint the full reason has. It
 * keeps the start and the end: the agent names what it tried first, then the
 * package manager's output, then its own conclusion. A phrase the hint needs
 * that sits between them is kept in place of the end.
 */
export function shortenSoftwareRemovalReason(reason: string, max: number): string {
  if (reason.length <= max) return reason;
  const start = reason.slice(0, Math.floor(max * 0.3));
  const rest = max - start.length - 1;
  const ends = `${start}…${reason.slice(-rest)}`;
  const found = findHint(reason);
  if (!found || softwareRemovalReasonHint(ends) === found.hint) return ends;
  // The phrase begins in the start and was cut, or lies in the dropped middle.
  if (found.index < start.length) return `${reason.slice(0, max - 1)}…`;
  return `${start}…${reason.slice(found.index, found.index + rest - 1)}…`;
}
