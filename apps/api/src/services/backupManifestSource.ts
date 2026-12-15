import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';
import { getManyValues, isMany, none } from 'stream-chain/core';
import * as streamJsonParser from 'stream-json/parser.js';
import {
  backupSnapshotManifestKey, isBackupObjectNotFound, isBackupObjectTooLarge, MANIFEST_STREAM_MAX_BYTES,
} from './backupSnapshotStorage';

type Kind = 'not_found' | 'too_large' | 'root_invalid' | 'over_limit' | 'segment_missing'
  | 'segment_size_mismatch' | 'segment_digest_mismatch' | 'segment_decode' | 'logical_mismatch' | 'transport';

export class ManifestSourceError extends Error {
  constructor(readonly kind: Kind, cause?: unknown, readonly segment = false) {
    super(cause instanceof Error ? cause.message : kind, { cause });
    this.name = 'ManifestSourceError';
  }
}

// Binding takes precedence over format validation. Unbound bytes cannot establish a format.
export class ManifestBindingError extends Error {
  constructor(readonly mismatch: 'size' | 'digest') { super(mismatch); }
}

export type ManifestLimits = Partial<Record<'rootBytes' | 'singleBytes' | 'partCount' | 'partDecodedBytes' | 'totalDecodedBytes', number>>;
// Format ceilings are independent of the operator's work budget.
const maxStoredPartBytes = 33 << 20;
const formatLimits = {
  rootBytes: 1 << 20, partCount: 512,
  partDecodedBytes: 32 << 20, totalDecodedBytes: 16 * 2 ** 30,
} as const satisfies ManifestLimits;

const budgetSettings = {
  manifest_bytes: 'BACKUP_MANIFEST_MAX_DECODED_BYTES',
  manifest_time: 'BACKUP_MANIFEST_TIME_BUDGET_MS',
  run_deadline: 'BACKUP_SNAPSHOT_CLEANUP_TIME_BUDGET_MS',
};

export class ManifestBudgetError extends ManifestSourceError {
  constructor(readonly reason: keyof typeof budgetSettings) {
    super('over_limit');
  }

  get setting() { return budgetSettings[this.reason]; }
}

function positiveInteger(value: string | undefined, fallback: number) {
  if (!value || !/^\d+$/.test(value.trim())) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function fileIndexSpoolMaxBytes() {
  return Math.min(
    positiveInteger(process.env.BACKUP_FILE_INDEX_SPOOL_MAX_BYTES, MANIFEST_STREAM_MAX_BYTES),
    formatLimits.partCount * maxStoredPartBytes,
  );
}

// Default to the format ceiling (512 × 32 MiB = 16 GiB). Operators can
// lower it independently of the time budget. 5M × 616 B = 3.08 GB, about 26 min at 2 MB/s including scanning.
export function manifestReadOptions(deadlineMs?: number) {
  return {
    limits: formatLimits,
    budget: {
      deadlineMs,
      maxBytes: positiveInteger(process.env.BACKUP_MANIFEST_MAX_DECODED_BYTES, formatLimits.totalDecodedBytes),
      maxMs: positiveInteger(process.env.BACKUP_MANIFEST_TIME_BUDGET_MS, 3_600_000),
    },
  };
}

type Reader = {
  open(key: string, maxBytes: number): Promise<NodeJS.ReadableStream>;
  /** Attestation checks upload completeness before decoding any part. */
  partSize?(key: string): Promise<number | null>;
};
type Digest = { size: number; sha256: string };
type Part = { ordinal: number; bytes: number; decodedBytes: number; sha256: string };
type Files = { entries: number; decodedBytes: number; decodedSha256: string; parts: Part[] };
export type ManifestSource = {
  format: 'single' | 'v4';
  rootKey: string;
  /** Complete after EOF for a streamed single object. */
  root: Digest;
  segmentKeys: string[];
  stream: Readable;
  verifyEntries(n: number): void;
};

const bound = (value: number | undefined, cap: number) => value && value > 0 ? Math.min(value, cap) : cap;
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function exact(value: unknown, names: string): value is Record<string, unknown> {
  const keys = names.split(' ');
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function parseV4Root(text: string) {
  let root: unknown;
  try { root = JSON.parse(text); } catch { return null; }
  if ((root as { formatVersion?: unknown } | null)?.formatVersion !== 4) return null;
  return root;
}

function classify(data: Buffer, id: string, limits: ManifestLimits): Files | null {
  const text = data.toString();
  const root = parseV4Root(text);
  if (!root) return null;
  const invalid = new ManifestSourceError('root_invalid');
  if (!isUtf8(data) || !exact(root, 'id formatVersion files') || root.id !== id ||
      !id || id === '.' || id === '..' || /[/\\\0]/.test(id)) throw invalid;
  const f = root.files;
  if (!exact(f, 'encoding entries decodedBytes decodedSha256 parts') ||
      f.encoding !== 'gzip-snapshot-json-v1' || !digest(f.decodedSha256) ||
      typeof f.entries !== 'number' || !Number.isSafeInteger(f.entries) || f.entries < 0 ||
      typeof f.decodedBytes !== 'number' || f.decodedBytes < 1 || f.decodedBytes > formatLimits.totalDecodedBytes ||
      !Array.isArray(f.parts) || !f.parts.length || f.parts.length > formatLimits.partCount) throw invalid;

  // JSON.parse already checked the grammar. Count all member separators outside
  // strings: any duplicate (even escaped) adds one beyond the exact schema.
  let members = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) { if (c === '\\') i++; }
    else if (c === ':') members++;
    else if (c === '.' || c === 'e' || c === 'E') throw invalid;
  }
  if (members !== 8 + 4 * f.parts.length) throw invalid;
  const cut = bound(limits.partDecodedBytes, formatLimits.partDecodedBytes);
  let total = 0;
  for (const [i, p] of f.parts.entries()) {
    if (!exact(p, 'ordinal bytes decodedBytes sha256') || p.ordinal !== i || !digest(p.sha256) ||
        typeof p.bytes !== 'number' || p.bytes < 1 || p.bytes > maxStoredPartBytes ||
        typeof p.decodedBytes !== 'number' || p.decodedBytes < 1 || p.decodedBytes > cut ||
        (i < f.parts.length - 1 && p.decodedBytes !== cut)) throw invalid;
    total += p.decodedBytes;
  }
  if (total !== f.decodedBytes) throw invalid;
  if (total > bound(limits.totalDecodedBytes, formatLimits.totalDecodedBytes) ||
      f.parts.length > bound(limits.partCount, formatLimits.partCount)) {
    throw new ManifestSourceError('over_limit');
  }
  return f as Files;
}

// As in backupManifestScanner, use unpacked tokens. Count independently of
// reference scanning: incremental attestations need this check too, and the
// wire budget charges a scalar once, regardless of tokenizer chunk boundaries.
function entryCounter(expected: number) {
  const parse = (streamJsonParser as unknown as {
    jsonParser(opts: { packValues: boolean }): (s: string | typeof none) => unknown;
  }).jsonParser({ packValues: false });
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  const invalid = new ManifestSourceError('logical_mismatch');
  let depth = 0;
  let started = false;
  let found = false;
  let key = '';
  let readingKey = false;
  let seenBackupPath = false;
  let wantFiles = false;
  let inFiles = false;
  let budget = 0;
  let entries = 0;

  // Track original bytes as token text has already lost whitespace and escapes.
  // The top-level files key, its array delimiters and EOF do not each get a
  // fresh window. Only top-level keys and tokens of entries/metadata do.
  const topKeys: boolean[] = [];
  let rawDepth = 0;
  let rawTopKey = false;
  let rawFiles = false;
  let window = 0;
  let quoted = false;
  let escaped = false;
  let literal = false;
  function checkWindow(chunk: Buffer) {
    let nextKey = 0;
    for (const byte of chunk) {
      if (++window > (8 << 20)) throw invalid;
      if (quoted) {
        if (escaped) escaped = false;
        else if (byte === 92) escaped = true;
        else if (byte === 34) {
          quoted = false;
          if (rawTopKey) {
            rawFiles = topKeys[nextKey++]!;
            rawTopKey = false;
          }
          if (!rawFiles || rawDepth > 2) window = 0;
        }
        continue;
      }
      if (byte === 32 || byte === 9 || byte === 10 || byte === 13 || byte === 44 || byte === 58) {
        if (literal && (!rawFiles || rawDepth > 2)) window = 1;
        literal = false;
        if (byte === 44 && rawDepth === 1) { rawTopKey = true; rawFiles = false; }
        continue;
      }
      if (byte >= 128 || byte < 32) throw invalid;
      if (byte === 34) {
        if (rawTopKey || (rawFiles && rawDepth === 2)) window = 1;
        quoted = true;
      } else if (byte === 123 || byte === 91) {
        if (rawDepth === 0) rawTopKey = true;
        rawDepth++;
        if (rawDepth > 1 && !(rawFiles && rawDepth === 2)) window = 0;
      } else if (byte === 125 || byte === 93) {
        rawDepth--;
        if (rawDepth > 0 && !(rawFiles && rawDepth === 1)) window = 0;
        literal = false;
      } else {
        if (!literal && rawFiles && rawDepth === 2) window = 1;
        literal = true;
      }
    }
    topKeys.length = 0;
  }
  function feed(input: string | typeof none) {
    const produced = parse(input);
    if (produced === none) return;
    const tokens = (isMany(produced as never) ? getManyValues(produced as never) : [produced]) as { name: string; value: string }[];
    for (const { name, value } of tokens) {
      if (!depth) {
        if (started || name !== 'startObject') throw invalid;
        started = true;
      }
      if ((depth === 1 || (inFiles && depth === 3)) && name === 'startKey') { readingKey = true; key = ''; }
      if (readingKey && name === 'stringChunk' && key.length <= 10) key += value;
      if (wantFiles) {
        if (name !== 'startArray' && name !== 'nullValue') throw invalid;
        inFiles = name === 'startArray';
        wantFiles = false;
      } else if (inFiles) {
        if (depth === 2 && name === 'endArray') inFiles = false;
        else {
          if (depth === 2 && (name.startsWith('start') || name.endsWith('Value'))) {
            seenBackupPath = false;
            entries++;
            budget = 1 << 20;
          }
          if (name === 'stringChunk' || name === 'numberChunk') budget -= value.length;
          else if (name === 'startString' || name === 'startNumber' || name === 'startKey') budget -= 24;
          else if (name.endsWith('Value') || name.endsWith('Object') || name.endsWith('Array')) budget -= 8;
          if (budget < 0) throw invalid;
        }
      }
      if (readingKey && name === 'endKey') {
        readingKey = false;
        if (depth === 1) {
          const filesKey = /^files$/iu.test(key);
          topKeys.push(filesKey);
          if (filesKey) {
            if (found) throw invalid;
            found = wantFiles = true;
          }
        } else if (/^backupPath$/iu.test(key)) {
          // Go accepts case aliases, and null does not clear a previously
          // decoded string. Neither may hide a live reference from JS.
          if (key !== 'backupPath' || seenBackupPath) throw invalid;
          seenBackupPath = true;
        }
      }
      if (name === 'startObject' || name === 'startArray') depth++;
      if (name === 'endObject' || name === 'endArray') depth--;
      if (depth > 10000 || (inFiles && depth > 34)) throw invalid;
    }
  }
  return {
    write(chunk: Buffer) {
      feed(decoder.decode(chunk, { stream: true }));
      checkWindow(chunk);
    },
    finish() {
      decoder.decode();
      feed(none);
      if (!found || depth || entries !== expected) throw invalid;
    },
  };
}

function storageError(error: unknown, segment: boolean) {
  if (error instanceof ManifestSourceError || error instanceof ManifestBindingError) return error;
  const kind = isBackupObjectNotFound(error) ? (segment ? 'segment_missing' : 'not_found')
    : isBackupObjectTooLarge(error) ? (segment ? 'segment_size_mismatch' : 'too_large') : 'transport';
  return new ManifestSourceError(kind, error, segment);
}

async function fetchPart(read: Reader, key: string, part: Part) {
  const stored = Buffer.allocUnsafe(part.bytes);
  let offset = 0;
  try {
    for await (const chunk of await read.open(key, part.bytes)) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (offset + bytes.length > stored.length) throw new ManifestSourceError('segment_size_mismatch');
      offset += bytes.copy(stored, offset);
    }
  } catch (error) { throw storageError(error, true); }
  if (offset !== part.bytes) throw new ManifestSourceError('segment_size_mismatch');
  if (createHash('sha256').update(stored).digest('hex') !== part.sha256) throw new ManifestSourceError('segment_digest_mismatch');
  return stored;
}

async function* inflate(stored: Buffer, expected: number): AsyncGenerator<Buffer> {
  const invalid = new ManifestSourceError('segment_decode');
  if (stored.length < 18 || stored.readUInt32LE() !== 0x00088b1f || stored.readUInt32LE(4) !== 0) throw invalid;
  const deflate = stored.subarray(10, -8);
  const inflater = createInflateRaw();
  let length = 0;
  let crc = 0;
  inflater.end(deflate);
  try {
    for await (const chunk of inflater) {
      length += chunk.length;
      if (length > expected) throw invalid;
      crc = crc32(chunk, crc);
      yield chunk;
    }
  } catch (cause) { throw new ManifestSourceError('segment_decode', cause); }
  if (inflater.bytesWritten !== deflate.length || length !== expected ||
      stored.readUInt32LE(stored.length - 8) !== crc || stored.readUInt32LE(stored.length - 4) !== length) throw invalid;
}

export async function openManifestSource(
  read: Reader, snapshotId: string, opts: {
    limits?: ManifestLimits;
    expected?: Digest;
    budget?: ReturnType<typeof manifestReadOptions>['budget'];
  } = {},
): Promise<ManifestSource> {
  const started = Date.now();
  const limits = opts.limits ?? {};
  const threshold = bound(limits.rootBytes, formatLimits.rootBytes);
  const cap = Math.min(opts.expected?.size ?? MANIFEST_STREAM_MAX_BYTES, MANIFEST_STREAM_MAX_BYTES);
  const rootKey = backupSnapshotManifestKey(snapshotId);
  const root = { size: 0, sha256: '' };
  const hash = createHash('sha256');
  const pending: Buffer[] = [];
  let input: AsyncIterator<Buffer | string> | undefined;
  function account(chunk: Buffer) {
    root.size += chunk.length;
    if (root.size > cap) throw new ManifestSourceError('too_large');
    hash.update(chunk);
  }
  function finishRoot() {
    root.sha256 = hash.digest('hex');
    if (!opts.expected) return;
    const mismatch = root.size !== opts.expected.size ? 'size' : root.sha256 !== opts.expected.sha256 ? 'digest' : null;
    if (mismatch) throw new ManifestBindingError(mismatch);
  }
  let ended = false;
  try {
    input = (await read.open(rootKey, cap))[Symbol.asyncIterator]();
    while (root.size <= threshold) {
      const item = await input.next();
      if (item.done) { ended = true; break; }
      const chunk = Buffer.isBuffer(item.value) ? item.value : Buffer.from(item.value);
      account(chunk);
      if (chunk.length) pending.push(chunk);
    }
  } catch (error) {
    await input?.return?.();
    throw storageError(error, false);
  }
  if (ended) finishRoot();
  const files = ended ? classify(Buffer.concat(pending), snapshotId, limits) : null;
  if (!files) {
    const singleLimit = bound(limits.singleBytes, cap);
    if (root.size > singleLimit) {
      await input.return?.();
      throw new ManifestSourceError('too_large');
    }
    async function* replay(iterator: AsyncIterator<Buffer | string>) {
      try {
        yield* pending;
        pending.length = 0;
        if (ended) return;
        for (;;) {
          const item = await iterator.next();
          if (item.done) break;
          const chunk = Buffer.isBuffer(item.value) ? item.value : Buffer.from(item.value);
          account(chunk);
          if (root.size > singleLimit) throw new ManifestSourceError('too_large');
          yield chunk;
        }
        finishRoot();
      } catch (error) { throw storageError(error, false); }
      finally { await iterator.return?.(); }
    }
    return { format: 'single', rootKey, root, segmentKeys: [], stream: Readable.from(replay(input)), verifyEntries() {} };
  }

  const segmentKeys = files.parts.map(p =>
    `snapshots/${snapshotId}/manifest-parts/${String(p.ordinal).padStart(6, '0')}-${p.sha256}.bin`);
  async function* logical(doc: Files) {
    const counter = entryCounter(doc.entries);
    const decoded = createHash('sha256');
    let length = 0;
    // Only v4 is interruptible. Charge actual output across all parts, never
    // trusting a declaration or using stored size as a proxy for work.
    function checkBudget() {
      const budget = opts.budget;
      if (!budget) return;
      const now = Date.now();
      if (budget.deadlineMs !== undefined && now >= budget.deadlineMs) throw new ManifestBudgetError('run_deadline');
      if (now - started >= budget.maxMs) throw new ManifestBudgetError('manifest_time');
      if (length > budget.maxBytes) throw new ManifestBudgetError('manifest_bytes');
    }
    if (read.partSize) {
      for (const part of doc.parts) {
        checkBudget();
        let size: number | null;
        try {
          size = await read.partSize(segmentKeys[part.ordinal]!);
        } catch (error) {
          checkBudget();
          throw storageError(error, true);
        }
        checkBudget();
        if (size === null) throw new ManifestSourceError('segment_missing');
        if (size !== part.bytes) throw new ManifestSourceError('segment_size_mismatch');
      }
    }
    for (const part of doc.parts) {
      checkBudget();
      const stored = await fetchPart(read, segmentKeys[part.ordinal]!, part).catch(error => {
        // A failed GET after preflight can also exhaust the attestation deadline.
        if (read.partSize) checkBudget();
        throw error;
      });
      checkBudget();
      for await (const chunk of inflate(stored, part.decodedBytes)) {
        length += chunk.length;
        checkBudget();
        decoded.update(chunk);
        try { counter.write(chunk); }
        catch (cause) { throw new ManifestSourceError('logical_mismatch', cause); }
        yield chunk;
      }
    }
    checkBudget();
    if (length !== doc.decodedBytes || decoded.digest('hex') !== doc.decodedSha256) throw new ManifestSourceError('logical_mismatch');
    try { counter.finish(); }
    catch (cause) { throw new ManifestSourceError('logical_mismatch', cause); }
  }
  return {
    format: 'v4', rootKey, root, segmentKeys, stream: Readable.from(logical(files)),
    verifyEntries(n) {
      if (n !== files.entries) throw new ManifestSourceError('logical_mismatch');
    },
  };
}
