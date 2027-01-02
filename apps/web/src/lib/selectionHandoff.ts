/**
 * Hands a list selection to another page by reference (feature #13852, plan
 * W3a3; spec "The deploy-software hand-off").
 *
 * The selection waits in `sessionStorage` under a random nonce and the URL
 * carries only the nonce (`/software#deploy=@<nonce>`), so a selection of any
 * size arrives whole. The reader takes it once: reading deletes it.
 *
 * - `ids`: the ticked device ids.
 * - `matching`: "all matching" as the list captured it, the effective server
 *   query and the rows unticked since. The reader resolves it on the server
 *   (`POST /devices/query/targets`); nothing re-derives it from page state.
 *
 * `sessionStorage` is per tab, so the hand-off works for a navigation in the
 * same tab. An entry is kept for `HANDOFF_TTL_MS`; older ones are dropped.
 */

export type HandoffSelection<Q = unknown> =
  | { mode: 'ids'; ids: string[] }
  | { mode: 'matching'; query: Q; excluded: string[] };

export const HANDOFF_STORAGE_PREFIX = 'breeze.selectionHandoff.';
export const HANDOFF_TTL_MS = 30 * 60 * 1000;
/** Old `#deploy=<id>,<id>,...` links carried at most this many ids. */
export const LEGACY_DEPLOY_HASH_MAX_IDS = 200;

const NONCE_PATTERN = /^[0-9a-f]{32}$/;
const ENTRY_VERSION = 1;

interface StoredEntry {
  v: number;
  at: number;
  selection: unknown;
}

/** The browser refused to store the selection (storage blocked or full). */
export class SelectionHandoffError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SelectionHandoffError';
  }
}

/**
 * 128 random bits as hex. `crypto.getRandomValues` works on plain-HTTP pages
 * too, where `crypto.randomUUID` is not available.
 */
function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function asSelection<Q>(value: unknown): HandoffSelection<Q> | null {
  if (!isRecord(value)) return null;
  if (value.mode === 'ids' && isStringArray(value.ids)) return { mode: 'ids', ids: value.ids };
  if (value.mode === 'matching' && isRecord(value.query) && isStringArray(value.excluded)) {
    return { mode: 'matching', query: value.query as Q, excluded: value.excluded };
  }
  return null;
}

function readEntry(storage: Storage, key: string): StoredEntry | null {
  const raw = storage.getItem(key);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && parsed.v === ENTRY_VERSION && typeof parsed.at === 'number') {
      return parsed as unknown as StoredEntry;
    }
  } catch {
    // Not one of ours.
  }
  return null;
}

/** Drops hand-off entries older than the TTL, and ones that cannot be read. */
function pruneExpired(storage: Storage, now: number): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(HANDOFF_STORAGE_PREFIX)) keys.push(key);
  }
  for (const key of keys) {
    const entry = readEntry(storage, key);
    if (!entry || now - entry.at > HANDOFF_TTL_MS) storage.removeItem(key);
  }
}

/**
 * Stores the selection and returns its nonce.
 * @throws SelectionHandoffError when the browser refuses the write.
 */
export function putSelection<Q>(selection: HandoffSelection<Q>, now: number = Date.now()): string {
  const nonce = newNonce();
  try {
    const storage = window.sessionStorage;
    pruneExpired(storage, now);
    const entry: StoredEntry = { v: ENTRY_VERSION, at: now, selection };
    storage.setItem(`${HANDOFF_STORAGE_PREFIX}${nonce}`, JSON.stringify(entry));
  } catch (err) {
    throw new SelectionHandoffError('The selection could not be stored for the hand-off.', { cause: err });
  }
  return nonce;
}

/**
 * Reads the selection stored under `nonce` and deletes it. Null when there is
 * none, it expired, it is not a selection, or storage cannot be read.
 */
export function takeSelection<Q = unknown>(nonce: string, now: number = Date.now()): HandoffSelection<Q> | null {
  if (!NONCE_PATTERN.test(nonce)) return null;
  const key = `${HANDOFF_STORAGE_PREFIX}${nonce}`;
  let entry: StoredEntry | null;
  try {
    const storage = window.sessionStorage;
    entry = readEntry(storage, key);
    storage.removeItem(key);
  } catch (err) {
    console.warn('[selectionHandoff] could not read the stored selection', err);
    return null;
  }
  if (!entry || now - entry.at > HANDOFF_TTL_MS) return null;
  return asSelection<Q>(entry.selection);
}

/** Where the deploy wizard picks up a stored selection. */
export function deployHandoffPath(nonce: string): string {
  return `/software#deploy=@${nonce}`;
}

/**
 * Where the deploy wizard opens for these devices. `orgId` names whose they
 * are: the wizard works in the header's organization, and a device's record
 * can stand open under another one.
 */
export function deployDevicesPath(ids: readonly string[], orgId?: string | null): string {
  return `/software#deploy=${ids.join(',')}${orgId ? `&org=${encodeURIComponent(orgId)}` : ''}`;
}

export type DeployHashTarget = { kind: 'ref'; nonce: string } | { kind: 'ids'; ids: string[]; orgId?: string };

/**
 * Reads the `deploy=` hash of `/software`: `@<nonce>` (a stored selection) or
 * comma-separated ids, with the devices' organization (`&org=<id>`) when the
 * link names it. Null for any other hash.
 */
export function parseDeployHash(hash: string): DeployHashTarget | null {
  const raw = hash.replace(/^#/, '');
  if (!raw.startsWith('deploy=')) return null;
  const [value = '', ...rest] = raw.slice('deploy='.length).split('&');
  if (value.startsWith('@')) {
    const nonce = value.slice(1);
    return nonce ? { kind: 'ref', nonce } : null;
  }
  const ids = value.split(',').filter(Boolean);
  if (ids.length === 0) return null;
  const orgId = new URLSearchParams(rest.join('&')).get('org');
  return { kind: 'ids', ids, ...(orgId ? { orgId } : {}) };
}
