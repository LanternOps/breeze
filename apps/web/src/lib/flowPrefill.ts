/**
 * Hands the choice of a script run dialog to the flow editor by reference
 * (feature #15666; spec "Schedule a script from the dialog that runs it", 4.2).
 *
 * The choice waits in `sessionStorage` under a random key and the address
 * carries only the key (`/flows/new#from=@<key>`), as in `selectionHandoff.ts`.
 * The reading rules differ, which is why this is not part of that file:
 *
 * - Reading keeps the entry, so a reload, Back and Forward find it again. The
 *   editor writes its changes back with `updateFlowPrefill`.
 * - The entry names the person who made it. For anyone else it is unknown, and
 *   it is deleted. It is also deleted at sign-out, when the draft is saved
 *   (`dropFlowPrefill`), and `FLOW_PREFILL_TTL_MS` after it was made.
 * - Every field is checked on reading. An entry of another shape (a newer or an
 *   older page wrote it) is deleted and never reaches the editor.
 *
 * `sessionStorage` is per tab, so the hand-off works for a navigation in the
 * same tab.
 */
import { registerLogoutHook } from '../stores/logoutHooks';
import { parseHashGrammar } from './hashParams';

export const FLOW_PREFILL_STORAGE_PREFIX = 'breeze.flowPrefill.';
export const FLOW_PREFILL_TTL_MS = 24 * 60 * 60 * 1000;
/** The longest name a flow document takes (`flowDocumentHead` in `@breeze/shared`). */
export const FLOW_PREFILL_NAME_MAX = 120;

export type FlowPrefillOwner = { scope: 'organization'; orgId: string } | { scope: 'partner' };

export interface FlowPrefill {
  /** Whose flow it is. The target belongs to this owner. */
  owner: FlowPrefillOwner;
  script: { id: string; name: string };
  parameters?: Record<string, string | number | boolean>;
  /** Only when it differs from the script's saved identity. */
  runAs?: 'system' | 'user';
  target: { type: 'devices' | 'groups'; items: Array<{ id: string; name: string }> };
  /** Only when every device is at this one site. */
  siteId?: string;
  /** Cut at `FLOW_PREFILL_NAME_MAX` characters when it is stored. */
  flowName: string;
  /** Path and hash of the page the person left. Anything else becomes `/flows`. */
  from: string;
}

/**
 * What the editor holds after a change. `text` is the document as text, also when it is not valid JSON.
 * `owner` is null when the person took the organization away and has not chosen one yet: the editor
 * then asks again and never falls back to `prefill.owner`.
 */
export interface FlowPrefillDraft {
  text: string;
  owner: FlowPrefillOwner | null;
  edited: boolean;
}

export interface StoredFlowPrefill {
  prefill: FlowPrefill;
  draft: FlowPrefillDraft | null;
  timezone: string | null;
}

interface StoredEntry extends StoredFlowPrefill {
  v: typeof ENTRY_VERSION;
  at: number;
  by: string;
  listSelection: unknown;
}

const KEY_PATTERN = /^[0-9a-f]{32}$/;
const ENTRY_VERSION = 1;
const FALLBACK_FROM = '/flows';

/** The choice could not be stored: storage is blocked or full, or the choice is not one that reading accepts. */
export class FlowPrefillError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FlowPrefillError';
  }
}

/** 128 random bits as hex. `crypto.randomUUID` is not available on plain-HTTP pages. */
function newKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const slotOf = (key: string) => `${FLOW_PREFILL_STORAGE_PREFIX}${key}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

function parseOwner(value: unknown): FlowPrefillOwner | null {
  if (!isRecord(value)) return null;
  if (value.scope === 'partner') return { scope: 'partner' };
  if (value.scope === 'organization' && isId(value.orgId)) return { scope: 'organization', orgId: value.orgId };
  return null;
}

function parseNamed(value: unknown): { id: string; name: string } | null {
  return isRecord(value) && isId(value.id) && typeof value.name === 'string'
    ? { id: value.id, name: value.name }
    : null;
}

function parseTarget(value: unknown): FlowPrefill['target'] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  if (value.type !== 'devices' && value.type !== 'groups') return null;
  const items: Array<{ id: string; name: string }> = [];
  for (const raw of value.items) {
    const item = parseNamed(raw);
    if (!item) return null;
    items.push(item);
  }
  return { type: value.type, items };
}

const isParameters = (value: unknown): value is Record<string, string | number | boolean> =>
  isRecord(value) && Object.values(value).every((v) => ['string', 'number', 'boolean'].includes(typeof v));

/** At most `FLOW_PREFILL_NAME_MAX` characters, without half of a surrogate pair at the end. */
function cutName(name: string): string {
  return name.slice(0, FLOW_PREFILL_NAME_MAX).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * A link of this application, else `/flows`. One `/` must start it, as in `getSafeNext`; the URL
 * parser decides about the rest, because it skips tabs and line breaks (`/<tab>/host`).
 */
function ownAddress(from: string): string {
  if (!/^\/(?![/\\])/.test(from)) return FALLBACK_FROM;
  try {
    return new URL(from, window.location.origin).origin === window.location.origin ? from : FALLBACK_FROM;
  } catch {
    return FALLBACK_FROM;
  }
}

function parsePrefill(value: unknown): FlowPrefill | null {
  if (!isRecord(value)) return null;
  const owner = parseOwner(value.owner);
  const script = parseNamed(value.script);
  const target = parseTarget(value.target);
  const { parameters, runAs, siteId, flowName, from } = value;
  if (!owner || !script || !target || typeof flowName !== 'string' || typeof from !== 'string') return null;
  if (parameters !== undefined && !isParameters(parameters)) return null;
  if (runAs !== undefined && runAs !== 'system' && runAs !== 'user') return null;
  if (siteId !== undefined && !isId(siteId)) return null;
  return {
    owner,
    script,
    ...(parameters !== undefined ? { parameters } : {}),
    ...(runAs !== undefined ? { runAs } : {}),
    target,
    ...(siteId !== undefined ? { siteId } : {}),
    flowName: cutName(flowName),
    from: ownAddress(from),
  };
}

function parseDraft(value: unknown): FlowPrefillDraft | null {
  if (!isRecord(value) || typeof value.text !== 'string' || typeof value.edited !== 'boolean') return null;
  const owner = parseOwner(value.owner);
  // Null is an answer of the person; a missing or unknown owner is not.
  if (!owner && value.owner !== null) return null;
  return { text: value.text, owner, edited: value.edited };
}

/** The entry in the text, or null when any part of it is not known. */
function parseEntry(raw: string): StoredEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== ENTRY_VERSION || typeof value.at !== 'number' || !isId(value.by)) return null;
  const prefill = parsePrefill(value.prefill);
  const draft = value.draft === null ? null : parseDraft(value.draft);
  if (!prefill || (value.draft !== null && !draft)) return null;
  if (value.timezone !== null && typeof value.timezone !== 'string') return null;
  return {
    v: ENTRY_VERSION,
    at: value.at,
    by: value.by,
    prefill,
    draft,
    timezone: value.timezone,
    listSelection: value.listSelection ?? null,
  };
}

const isUsable = (entry: StoredEntry | null, userId: string, now: number): entry is StoredEntry =>
  entry !== null && entry.by === userId && now - entry.at <= FLOW_PREFILL_TTL_MS;

/**
 * The entry of this person, or null. An entry that is expired, of another
 * person or of an unknown shape is deleted; a usable one never is. Without a
 * user id nobody is known yet, so nothing is read and nothing deleted.
 */
function readEntry(key: string, userId: string, now: number): StoredEntry | null {
  if (!KEY_PATTERN.test(key) || !userId) return null;
  try {
    const storage = window.sessionStorage;
    const raw = storage.getItem(slotOf(key));
    if (raw === null) return null;
    const entry = parseEntry(raw);
    if (isUsable(entry, userId, now)) return entry;
    storage.removeItem(slotOf(key));
  } catch (err) {
    console.warn('[flowPrefill] could not read the stored choice', err);
  }
  return null;
}

function ownSlots(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i))
    .filter((slot): slot is string => slot?.startsWith(FLOW_PREFILL_STORAGE_PREFIX) ?? false);
}

/** Drops the entries that `readEntry` would drop for this person. Returns the slots of the others, the oldest first. */
function prune(storage: Storage, userId: string, now: number): string[] {
  const kept: Array<{ slot: string; at: number }> = [];
  for (const slot of ownSlots(storage)) {
    const entry = parseEntry(storage.getItem(slot) ?? '');
    if (isUsable(entry, userId, now)) kept.push({ slot, at: entry.at });
    else storage.removeItem(slot);
  }
  return kept.sort((a, b) => a.at - b.at).map(({ slot }) => slot);
}

/** Writes the entry. While the browser refuses, deletes the next of `older` and tries again; throws when none is left. */
function writeMakingRoom(storage: Storage, slot: string, text: string, older: readonly string[]): void {
  for (const next of older) {
    try {
      storage.setItem(slot, text);
      return;
    } catch {
      storage.removeItem(next);
    }
  }
  storage.setItem(slot, text);
}

/**
 * Stores the choice and returns its key. `listSelection` is what the list wants
 * back when the person returns to it (`readListSelection`); it is kept as given.
 * When the storage is full, this person's older entries make room, the oldest first:
 * for the choice only. A selection that does not fit beside them is left out.
 * @throws FlowPrefillError when the choice could not be stored.
 */
export function putFlowPrefill(
  p: FlowPrefill,
  by: { userId: string; listSelection?: unknown },
  now: number = Date.now(),
): string {
  const key = newKey();
  try {
    // Through the reader's own checks, so that nothing is stored that it would refuse.
    const entry = parseEntry(JSON.stringify({
      v: ENTRY_VERSION, at: now, by: by.userId, prefill: p, draft: null, timezone: null, listSelection: null,
    }));
    if (!entry) throw new TypeError('The choice has a field that cannot be stored.');
    const storage = window.sessionStorage;
    const older = prune(storage, by.userId, now);
    if (by.listSelection !== undefined && by.listSelection !== null) {
      try {
        storage.setItem(slotOf(key), JSON.stringify({ ...entry, listSelection: by.listSelection }));
        return key;
      } catch (err) {
        console.warn('[flowPrefill] the selection of the list could not be stored; the choice goes without it', err);
      }
    }
    writeMakingRoom(storage, slotOf(key), JSON.stringify(entry), older);
  } catch (err) {
    throw new FlowPrefillError('The choice could not be stored for the flow editor.', { cause: err });
  }
  return key;
}

/** Reads the choice and keeps it. Null when there is none for this person (see `readEntry`). */
export function readFlowPrefill(key: string, userId: string, now: number = Date.now()): StoredFlowPrefill | null {
  const entry = readEntry(key, userId, now);
  return entry && { prefill: entry.prefill, draft: entry.draft, timezone: entry.timezone };
}

/**
 * Writes what the editor holds now back to the entry. Fields that are not given
 * stay, and the entry does not live longer. False when there is no entry for
 * this person, the browser refused the write, or the change is one that reading
 * would refuse (an organization without an id; an owner not chosen is null);
 * then the entry is as before. No other entry is deleted to make room; the
 * selection of the list in this one is, because the person's work comes first.
 */
export function updateFlowPrefill(
  key: string,
  userId: string,
  change: { draft?: FlowPrefillDraft; timezone?: string },
): boolean {
  const entry = readEntry(key, userId, Date.now());
  if (!entry) return false;
  const next: StoredEntry = {
    ...entry,
    draft: change.draft ?? entry.draft,
    timezone: change.timezone ?? entry.timezone,
  };
  try {
    const text = JSON.stringify(next);
    if (!parseEntry(text)) throw new TypeError('The change has a field that cannot be stored.');
    try {
      window.sessionStorage.setItem(slotOf(key), text);
    } catch (err) {
      if (entry.listSelection === null) throw err;
      window.sessionStorage.setItem(slotOf(key), JSON.stringify({ ...next, listSelection: null }));
    }
    return true;
  } catch (err) {
    console.warn('[flowPrefill] could not store the change', err);
    return false;
  }
}

/** The `listSelection` given to `putFlowPrefill`, unchecked. Null when there is none for this person. */
export function readListSelection(key: string, userId: string, now: number = Date.now()): unknown {
  return readEntry(key, userId, now)?.listSelection ?? null;
}

/** Takes only the `listSelection` out of the entry; the choice and the draft stay. Never throws. */
export function dropListSelection(key: string, userId: string): void {
  const entry = readEntry(key, userId, Date.now());
  if (!entry || entry.listSelection === null) return;
  try {
    window.sessionStorage.setItem(slotOf(key), JSON.stringify({ ...entry, listSelection: null }));
  } catch (err) {
    console.warn('[flowPrefill] could not take the selection of the list out of the stored choice', err);
  }
}

/** Deletes the entry. Never throws: at worst the entry is dropped later, when it has expired. */
export function dropFlowPrefill(key: string): void {
  try {
    window.sessionStorage.removeItem(slotOf(key));
  } catch (err) {
    console.warn('[flowPrefill] could not delete the stored choice', err);
  }
}

/** Where the flow editor opens with the stored choice. */
export function flowPrefillPath(key: string): string {
  return `/flows/new#from=@${key}`;
}

/** The key in `from=@<key>`, in any place of the hash. Null when there is none of the right shape. */
export function flowPrefillKeyOf(hash: string): string | null {
  const values = parseHashGrammar(hash, []).params.from;
  if (values?.length !== 1 || !values[0]!.startsWith('@')) return null;
  const key = values[0]!.slice(1);
  return KEY_PATTERN.test(key) ? key : null;
}

registerLogoutHook(() => {
  const storage = window.sessionStorage;
  for (const slot of ownSlots(storage)) storage.removeItem(slot);
});
