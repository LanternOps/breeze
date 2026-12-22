/*
 * "Copy all details" on This computer (#13240 W02, spec §3.6): a plain-text
 * block a person can paste to a technician. Only the facts below, each line
 * omitted when its value is unknown. Never a token, an agent, device or org
 * id, or the server address: the facts type has no slot for them.
 */

export interface CopyFacts {
  name: string;
  account: { username: string; realName: string | null } | null;
  ipAddresses: readonly string[];
  /** "Windows 11 23H2". */
  system: string;
  model: string | null;
  serial: string | null;
  /** RFC 3339. */
  lastRestart: string | null;
  assistVersion: string | null;
}

export interface CopyLabels {
  computer: string;
  signedIn: string;
  ip: string;
  system: string;
  model: string;
  serial: string;
  lastRestart: string;
  assistVersion: string;
}

/** The English labels (the fixed format in the plan); the tab passes localized ones. */
export const COPY_LABELS_EN: CopyLabels = {
  computer: 'Computer',
  signedIn: 'Signed in',
  ip: 'IP',
  system: 'System',
  model: 'Model',
  serial: 'Serial',
  lastRestart: 'Last restart',
  assistVersion: 'Assist version',
};

const pad = (n: number) => String(n).padStart(2, '0');

/** An RFC 3339 time as local `YYYY-MM-DD HH:MM`, or null. */
export function formatLocalMinute(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "Dana Lopez (dlopez)", or the username alone. */
export function signedInLine(account: CopyFacts['account']): string | null {
  if (!account) return null;
  const username = account.username.trim();
  if (account.realName && username) return `${account.realName} (${username})`;
  return account.realName || username || null;
}

export function formatDetailsForCopy(c: CopyFacts, labels: CopyLabels): string {
  const lines: Array<[string, string | null]> = [
    [labels.computer, c.name || null],
    [labels.signedIn, signedInLine(c.account)],
    [labels.ip, c.ipAddresses.length ? c.ipAddresses.join(', ') : null],
    [labels.system, c.system || null],
    [labels.model, c.model],
    [labels.serial, c.serial],
    [labels.lastRestart, formatLocalMinute(c.lastRestart)],
    [labels.assistVersion, c.assistVersion],
  ];
  return lines
    .filter((line): line is [string, string] => !!line[1])
    .map(([label, value]) => `${label}: ${value}`)
    .join('\n');
}
