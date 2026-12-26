import { createHash, randomBytes } from 'node:crypto';

export type GcRunHasher = (key: string) => bigint;

export function createGcRunHasher(salt = randomBytes(16)): GcRunHasher {
  return key => createHash('sha256').update(salt).update(key, 'utf16le').digest().readBigUInt64BE();
}

let warned = false;
export function resolveBackupGcLiveSetMode(): 'hashed' | 'exact' {
  const mode = process.env.BACKUP_GC_LIVE_SET_MODE?.trim().toLowerCase();
  if (mode === 'exact') return mode;
  if (mode && mode !== 'hashed' && !warned) {
    warned = true;
    console.warn('[BackupGC] Invalid BACKUP_GC_LIVE_SET_MODE, using hashed');
  }
  return 'hashed';
}

export type KeySetFingerprint = { count: number; lane0: number; lane1: number };

export function emptyKeySetFingerprint(): KeySetFingerprint {
  return { count: 0, lane0: 0, lane1: 0 };
}

export function exactFingerprintHash(key: string): bigint {
  return createHash('sha256').update(key).digest().readBigUInt64BE();
}

export function addHashToFingerprint(fp: KeySetFingerprint, value: bigint) {
  fp.count++;
  fp.lane0 = (fp.lane0 + Number(value >> 32n)) >>> 0;
  fp.lane1 = (fp.lane1 + Number(value & 0xffffffffn)) >>> 0;
}

function groupFingerprint(groups: Map<string, KeySetFingerprint>, id: string | null) {
  if (id === null) return null;
  let fp = groups.get(id);
  if (!fp) {
    fp = emptyKeySetFingerprint();
    // An id sliced from a manifest key must not retain the scanner's buffer.
    groups.set(ownedKeyCopy(id), fp);
  }
  return fp;
}

export interface LiveKeySet {
  has(key: string): boolean;
  readonly size: number;
  readonly chargedBytes: number;
}

export interface LiveKeyBuilder extends LiveKeySet {
  add(key: string, groupId: string | null): void;
  addExtra(key: string, groupId?: string | null): void;
  seal(): void;
}

const LIVE_KEY_OVERHEAD_BYTES = 96;
const ABOVE_LATIN1 = /[^\u0000-\u00ff]/;

function liveKeyCostBytes(key: string): number {
  return (ABOVE_LATIN1.test(key) ? 2 * key.length : key.length) + LIVE_KEY_OVERHEAD_BYTES;
}

export class BackupGcLiveSetBudgetError extends Error {
  constructor(maxBytes: number) {
    super(`live-key set is over its ${maxBytes}-byte budget (BACKUP_GC_LIVE_SET_MAX_BYTES)`);
    this.name = 'BackupGcLiveSetBudgetError';
  }
}

/**
 * A copy of a key that holds only its own characters. V8 may represent a
 * string the manifest scanner builds as a slice of, or a rope over, the larger
 * text it came from, which keeps that text alive, and the live set keeps every
 * key for the whole sweep: measured on a 200,000-entry
 * manifest with 132-character keys, the set held 365 bytes per key as the
 * scanner returned them and 180 once copied (#11232). The JSON round trip is
 * exact for every UTF-16 code unit; a UTF-8 one would rewrite a lone surrogate.
 */
function ownedKeyCopy(key: string): string {
  return JSON.parse(JSON.stringify(key)) as string;
}

export class ExactLiveKeySet implements LiveKeyBuilder {
  readonly fingerprints = new Map<string, KeySetFingerprint>();
  readonly keys = new Set<string>();
  chargedBytes = 0;
  constructor(private readonly maxBytes: number) {}
  get size() { return this.keys.size; }
  has(key: string) { return this.keys.has(key); }
  add(key: string, groupId: string | null) {
    if (this.has(key)) return;
    const cost = liveKeyCostBytes(key);
    if (this.chargedBytes + cost > this.maxBytes) throw new BackupGcLiveSetBudgetError(this.maxBytes);
    this.keys.add(ownedKeyCopy(key));
    this.chargedBytes += cost;
    const fp = groupFingerprint(this.fingerprints, groupId);
    if (fp) addHashToFingerprint(fp, exactFingerprintHash(key));
  }
  addExtra(key: string, groupId: string | null = null) { this.add(key, groupId); }
  seal() {}
}

// Allow for the bigint and Map entry (roughly 50–70 bytes in V8).
const PENDING_ENTRY_BYTES = 72;

export class HashedLiveKeySet implements LiveKeyBuilder {
  readonly fingerprints = new Map<string, KeySetFingerprint>();
  private held = new BigUint64Array(0);
  private readonly pending = new Map<bigint, KeySetFingerprint | null>();
  peakChargedBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly hash: GcRunHasher,
    private readonly batchSize = 1_048_576,
  ) {}

  get size() { return this.held.length + this.pending.size; }
  get chargedBytes() { return 16 * this.held.length + PENDING_ENTRY_BYTES * this.pending.size; }

  private contains(value: bigint): boolean {
    let lo = 0;
    let hi = this.held.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const current = this.held[mid]!;
      if (current === value) return true;
      if (current < value) lo = mid + 1;
      else hi = mid;
    }
    return false;
  }

  has(key: string) {
    if (this.pending.size) throw new Error('GC live set queried before seal');
    return this.contains(this.hash(key));
  }

  add(key: string, groupId: string | null) {
    const value = this.hash(key);
    // Reject out-of-range hashes before a typed array could silently truncate one.
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error('Invalid GC hash');
    if (this.pending.has(value) || this.contains(value)) return;
    if (this.chargedBytes + PENDING_ENTRY_BYTES > this.maxBytes) throw new BackupGcLiveSetBudgetError(this.maxBytes);
    this.pending.set(value, groupFingerprint(this.fingerprints, groupId));
    this.peakChargedBytes = Math.max(this.peakChargedBytes, this.chargedBytes);
    if (this.pending.size === this.batchSize) this.seal();
  }

  addExtra(key: string, groupId: string | null = null) { this.add(key, groupId); }

  seal() {
    if (!this.pending.size) return;
    // Both inputs are unique and disjoint: add checked the pending and held sets.
    const batch = BigUint64Array.from(this.pending.keys()).sort();
    const merged = new BigUint64Array(this.size);
    let i = 0;
    let out = 0;
    for (const value of batch) {
      while (i < this.held.length && this.held[i]! < value) merged[out++] = this.held[i++]!;
      merged[out++] = value;
      const fp = this.pending.get(value);
      if (fp) addHashToFingerprint(fp, value);
    }
    merged.set(this.held.subarray(i), out);
    this.held = merged;
    this.pending.clear();
  }
}

/** Adds to `target` only what a backup references outside its own folder. */
export class ExternalRefBuilder implements LiveKeyBuilder {
  constructor(private readonly target: LiveKeyBuilder, private readonly bareKey: string) {}
  get size() { return this.target.size; }
  get chargedBytes() { return this.target.chargedBytes; }
  has(key: string) { return this.target.has(key); }
  add(key: string) {
    if (key !== this.bareKey && !key.startsWith(this.bareKey + '/')) this.target.add(key, null);
  }
  addExtra(key: string) { this.add(key); }
  /** The owner of `target` seals it once, after the last backup. */
  seal() {}
}

/** A fenced prefix is already protected in full. Persist only exact external keys in insertion order. */
export class ExternalRefCollector extends ExactLiveKeySet {
  private readonly prefix: string;

  constructor(maxBytes: number, private readonly bareKey: string) {
    super(maxBytes);
    this.prefix = bareKey + '/';
  }

  override add(key: string) {
    if (key !== this.bareKey && !key.startsWith(this.prefix)) super.add(key, null);
  }
}
