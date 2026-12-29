#!/usr/bin/env node
// Patch advisory feed publisher (#14129 wave #14138, plan W5b Task 2, spec §10.1, contract C8).
//
//   node publish.mjs --exports <dir> --previous <dir> --out <dir> [--first-publish] [--now <iso>]
//
// Merges the approved-advisory exports of every hosted region (one JSON file each in --exports),
// carries the previous signed feed forward (--previous: its manifest.json, signature and pages),
// assigns ids, revisions and sequence numbers, writes content-addressed pages, manifest.json and
// manifest.json.ed25519 into --out, and verifies its own signature before writing anything.
//
// Node standard library only, and no network access: the workflow downloads the exports and the
// previous feed, and uploads the output. The signing key comes from
// PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY (the feed's own key; no other key variable is read).
// PATCH_ADVISORY_FEED_PUBLIC_KEYS, when set, is the public key list consumers trust: the new
// signature must verify under one of them, and the previous manifest may be signed by any of them
// (key rotation).
//
// Deterministic: a run with no change writes a byte-identical manifest and signature.

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// ── Contract constants. An API test asserts these equal the shared TypeScript ones. ──────────
export const FEED_NAMESPACE = 'patch-advisories';
export const PAGE_SIZE = 200;
export const MAX_AFFECTED_FROM_VERSIONS = 10;
export const PACKAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
export const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const SEVERITIES = Object.freeze(['removes_app', 'fails_to_install']);
export const FAILURE_CLASSES = Object.freeze([
  'installer_failed',
  'hash_mismatch',
  'download_failed',
  'no_applicable_installer',
  'disk_full',
  'network',
  'app_in_use',
  'pending_reboot',
  'blocked_by_policy',
  'timed_out',
  'unknown',
]);
export const STATES = Object.freeze(['active', 'withdrawn']);
export const SOURCES = Object.freeze(['winget']);

const PRIVATE_KEY_ENV = 'PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY';
const PUBLIC_KEYS_ENV = 'PATCH_ADVISORY_FEED_PUBLIC_KEYS';
const MAX_REVISION = 2_147_483_647;

/** A uuid in any value position would be a tenant identifier; refused even where the pattern allows it. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PAGE_FILE_PATTERN = /^entries-\d{6,}-[0-9a-f]{8}\.json$/;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const DRAFT_REQUIRED = ['source', 'packageId', 'version', 'severity', 'failureClass', 'state', 'issuedAt', 'expiresAt'];
const DRAFT_KEYS = new Set([...DRAFT_REQUIRED, 'affectedFromVersions']);
const ENTRY_KEYS = new Set(['id', 'revision', 'seq', ...DRAFT_KEYS]);
const EXPORT_KEYS = new Set(['schemaVersion', 'generatedAt', 'entries']);
const MANIFEST_KEYS = new Set(['schemaVersion', 'feed', 'baseSeq', 'headSeq', 'generatedAt', 'pages']);
const PAGE_KEYS = new Set(['file', 'firstSeq', 'lastSeq', 'sha256', 'size']);

export class PublishError extends Error {}

const fail = (message) => {
  throw new PublishError(message);
};

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function checkKeys(obj, allowed, where) {
  if (!isPlainObject(obj)) fail(`${where}: must be a JSON object`);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`${where}: unexpected key ${JSON.stringify(key)}`);
  }
}

function checkIso(value, field, where) {
  if (typeof value !== 'string' || !ISO_DATETIME.test(value) || Number.isNaN(Date.parse(value))) {
    fail(`${where}: ${field} must be an ISO 8601 date-time with an offset`);
  }
  return new Date(value).toISOString();
}

function checkPatterned(value, pattern, field, where) {
  if (typeof value !== 'string' || !pattern.test(value) || UUID_PATTERN.test(value)) {
    fail(`${where}: ${field} is not a valid ${field === 'packageId' ? 'package id' : 'version'}`);
  }
  return value;
}

function checkInt(value, field, where, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${where}: ${field} must be an integer from ${min} to ${max}`);
  return value;
}

/** One draft (export entry) or full entry, validated and normalised. */
function validateEntryFields(raw, where, { full }) {
  checkKeys(raw, full ? ENTRY_KEYS : DRAFT_KEYS, where);
  for (const key of full ? ['id', 'revision', 'seq', ...DRAFT_REQUIRED] : DRAFT_REQUIRED) {
    if (!(key in raw)) fail(`${where}: missing key ${JSON.stringify(key)}`);
  }
  if (!SOURCES.includes(raw.source)) fail(`${where}: source must be one of ${SOURCES.join(', ')}`);
  const packageId = checkPatterned(raw.packageId, PACKAGE_ID_PATTERN, 'packageId', where);
  const version = checkPatterned(raw.version, VERSION_PATTERN, 'version', where);
  if (!SEVERITIES.includes(raw.severity)) fail(`${where}: severity must be one of ${SEVERITIES.join(', ')}`);
  if (raw.failureClass !== null && !FAILURE_CLASSES.includes(raw.failureClass)) {
    fail(`${where}: failureClass must be null or one of ${FAILURE_CLASSES.join(', ')}`);
  }
  if (!STATES.includes(raw.state)) fail(`${where}: state must be one of ${STATES.join(', ')}`);
  let affectedFromVersions;
  if ('affectedFromVersions' in raw) {
    const list = raw.affectedFromVersions;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_AFFECTED_FROM_VERSIONS) {
      fail(`${where}: affectedFromVersions must be an array of 1 to ${MAX_AFFECTED_FROM_VERSIONS} versions (omit it when empty)`);
    }
    list.forEach((v, i) => checkPatterned(v, VERSION_PATTERN, 'version', `${where} affectedFromVersions[${i}]`));
    if (new Set(list).size !== list.length) fail(`${where}: affectedFromVersions has a repeated version`);
    affectedFromVersions = [...list];
  }
  const out = {
    source: raw.source,
    packageId,
    version,
    severity: raw.severity,
    failureClass: raw.severity === 'removes_app' ? null : raw.failureClass,
    ...(affectedFromVersions ? { affectedFromVersions } : {}),
    state: raw.state,
    issuedAt: checkIso(raw.issuedAt, 'issuedAt', where),
    expiresAt: checkIso(raw.expiresAt, 'expiresAt', where),
  };
  if (!full) return out;
  if (typeof raw.id !== 'string' || raw.id !== entryId(out)) fail(`${where}: id does not match its source, packageId and version`);
  return {
    id: raw.id,
    revision: checkInt(raw.revision, 'revision', where, 1, MAX_REVISION),
    seq: checkInt(raw.seq, 'seq', where, 1, Number.MAX_SAFE_INTEGER),
    ...out,
  };
}

const mergeKey = (d) => `${d.source}|${d.packageId.toLowerCase()}|${d.version.toLowerCase()}`;

/** The feed id: the first 32 hex characters of sha256("source|packageId|version"), lower-cased. */
export function entryId(d) {
  return sha256Hex(mergeKey(d)).slice(0, 32);
}

/** Parses one export file's bytes; `name` is used in error messages. */
export function parseExportFile(bytes, name) {
  let raw;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    fail(`${name}: not valid JSON (${err.message})`);
  }
  checkKeys(raw, EXPORT_KEYS, name);
  if (raw.schemaVersion !== 1) fail(`${name}: schemaVersion must be 1`);
  checkIso(raw.generatedAt, 'generatedAt', name);
  if (!Array.isArray(raw.entries)) fail(`${name}: entries must be an array`);
  const seen = new Set();
  return raw.entries.map((entry, i) => {
    const draft = validateEntryFields(entry, `${name} entries[${i}]`, { full: false });
    const key = mergeKey(draft);
    if (seen.has(key)) fail(`${name} entries[${i}]: duplicate entry for ${draft.packageId} ${draft.version}`);
    seen.add(key);
    return draft;
  });
}

const minBy = (items, pick) => items.map(pick).sort(cmp)[0];
const maxBy = (items, pick) => items.map(pick).sort(cmp).at(-1);

/**
 * Merges every region's drafts by (source, packageId, version), case-insensitively. Returns a Map
 * of id → draft. When regions disagree: `active` beats `withdrawn`; from the drafts in the winning
 * state, `removes_app` beats `fails_to_install`, the latest expiry and earliest issue time win,
 * and the failure class is that of the latest-expiring `fails_to_install` draft.
 * `affectedFromVersions` is the union over every draft (sorted, at most 10).
 */
export function mergeDrafts(draftLists) {
  const groups = new Map();
  for (const list of draftLists) {
    for (const d of list) {
      const key = mergeKey(d);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(d);
    }
  }
  const merged = new Map();
  for (const drafts of groups.values()) {
    const state = drafts.some((d) => d.state === 'active') ? 'active' : 'withdrawn';
    const winners = drafts.filter((d) => d.state === state);
    const severity = winners.some((d) => d.severity === 'removes_app') ? 'removes_app' : 'fails_to_install';
    let failureClass = null;
    if (severity === 'fails_to_install') {
      const ranked = [...winners].sort((a, b) =>
        cmp(b.expiresAt, a.expiresAt)
        || (a.failureClass === null) - (b.failureClass === null)
        || cmp(a.failureClass ?? '', b.failureClass ?? ''));
      failureClass = ranked[0].failureClass;
    }
    const versions = [...new Set(drafts.flatMap((d) => d.affectedFromVersions ?? []))].sort(cmp).slice(0, MAX_AFFECTED_FROM_VERSIONS);
    const d = {
      source: drafts[0].source,
      packageId: minBy(drafts, (x) => x.packageId),
      version: minBy(drafts, (x) => x.version),
      severity,
      failureClass,
      ...(versions.length > 0 ? { affectedFromVersions: versions } : {}),
      state,
      issuedAt: minBy(winners, (x) => x.issuedAt),
      expiresAt: maxBy(winners, (x) => x.expiresAt),
    };
    merged.set(entryId(d), d);
  }
  return merged;
}

/** An entry with its keys in the canonical order. */
function canonicalEntry(e) {
  return {
    id: e.id,
    revision: e.revision,
    seq: e.seq,
    source: e.source,
    packageId: e.packageId,
    version: e.version,
    severity: e.severity,
    failureClass: e.failureClass,
    ...(e.affectedFromVersions && e.affectedFromVersions.length > 0 ? { affectedFromVersions: e.affectedFromVersions } : {}),
    state: e.state,
    issuedAt: e.issuedAt,
    expiresAt: e.expiresAt,
  };
}

/** Everything but id, revision and seq, as canonical JSON. */
function contentOf(e) {
  const { id: _id, revision: _r, seq: _s, ...content } = canonicalEntry({ ...e, id: '', revision: 0, seq: 0 });
  return JSON.stringify(content);
}

// ── Keys ─────────────────────────────────────────────────────────────────────────────────────

export function parsePrivateKey(value) {
  let key;
  try {
    const trimmed = value.trim();
    key = trimmed.includes('BEGIN PRIVATE KEY')
      ? createPrivateKey(trimmed)
      : createPrivateKey({ key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    fail(`${PRIVATE_KEY_ENV} could not be parsed (expected a PEM PRIVATE KEY or base64 PKCS8 DER)`);
  }
  if (key.asymmetricKeyType !== 'ed25519') fail(`${PRIVATE_KEY_ENV} is not an Ed25519 key`);
  return key;
}

export function parsePublicKeyList(raw) {
  const values = (raw ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  return values.map((value, i) => {
    let key;
    try {
      if (value.includes('BEGIN PUBLIC KEY')) {
        key = createPublicKey(value);
      } else {
        const decoded = Buffer.from(value, 'base64');
        key = decoded.length === 32
          ? createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, decoded]), format: 'der', type: 'spki' })
          : createPublicKey({ key: decoded, format: 'der', type: 'spki' });
      }
    } catch {
      fail(`${PUBLIC_KEYS_ENV} entry ${i + 1} is not a public key`);
    }
    if (key.asymmetricKeyType !== 'ed25519') fail(`${PUBLIC_KEYS_ENV} entry ${i + 1} is not an Ed25519 key`);
    return key;
  });
}

function verifiesUnder(bytes, signature, keys) {
  return keys.some((k) => {
    try {
      return verify(null, bytes, k, signature);
    } catch {
      return false;
    }
  });
}

function decodeSignature(text) {
  const sig = Buffer.from(String(text).trim(), 'base64');
  return sig.length === 64 ? sig : null;
}

// ── Previous feed ────────────────────────────────────────────────────────────────────────────

/**
 * Reads and checks the previous feed in `dir`: signature (under any of `trustedKeys`), manifest
 * shape, every page's size and sha256, every entry, and contiguous sequences. Returns null when
 * the directory holds no manifest.json.
 */
export function readPreviousFeed(dir, trustedKeys) {
  const manifestPath = path.join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  const manifestBytes = readFileSync(manifestPath);
  const sigPath = `${manifestPath}.ed25519`;
  if (!existsSync(sigPath)) fail('previous feed: manifest.json.ed25519 is missing');
  const signature = decodeSignature(readFileSync(sigPath, 'utf8'));
  if (!signature || !verifiesUnder(manifestBytes, signature, trustedKeys)) {
    fail(`previous manifest signature does not verify under the signing key or ${PUBLIC_KEYS_ENV}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (err) {
    fail(`previous manifest is not valid JSON (${err.message})`);
  }
  checkKeys(manifest, MANIFEST_KEYS, 'previous manifest');
  if (manifest.schemaVersion !== 1) fail('previous manifest: schemaVersion must be 1');
  if (manifest.feed !== FEED_NAMESPACE) fail(`previous manifest: feed must be ${FEED_NAMESPACE}`);
  checkIso(manifest.generatedAt, 'generatedAt', 'previous manifest');
  const headSeq = checkInt(manifest.headSeq, 'headSeq', 'previous manifest', 0, Number.MAX_SAFE_INTEGER);
  const baseSeq = checkInt(manifest.baseSeq, 'baseSeq', 'previous manifest', 1, headSeq + 1);
  if (!Array.isArray(manifest.pages)) fail('previous manifest: pages must be an array');

  const entries = [];
  for (const [i, page] of manifest.pages.entries()) {
    const where = `previous manifest pages[${i}]`;
    checkKeys(page, PAGE_KEYS, where);
    if (typeof page.file !== 'string' || !PAGE_FILE_PATTERN.test(page.file)) fail(`${where}: bad page file name`);
    const pagePath = path.join(dir, page.file);
    if (!existsSync(pagePath)) fail(`previous page ${page.file} is missing`);
    const body = readFileSync(pagePath);
    if (body.length !== page.size) fail(`previous page ${page.file}: size ${body.length} does not match the manifest's ${page.size}`);
    if (sha256Hex(body) !== page.sha256) fail(`previous page ${page.file}: sha256 does not match the manifest`);
    let list;
    try {
      list = JSON.parse(body.toString('utf8'));
    } catch (err) {
      fail(`previous page ${page.file} is not valid JSON (${err.message})`);
    }
    if (!Array.isArray(list)) fail(`previous page ${page.file} is not a JSON array`);
    list.forEach((raw, j) => {
      const e = validateEntryFields(raw, `previous page ${page.file} entry ${j}`, { full: true });
      if (e.seq < page.firstSeq || e.seq > page.lastSeq) fail(`previous page ${page.file} entry ${j}: seq outside the page's range`);
      entries.push(e);
    });
  }
  entries.sort((a, b) => a.seq - b.seq);
  let expected = baseSeq;
  for (const e of entries) {
    if (e.seq !== expected) fail(`previous feed: expected sequence ${expected}, found ${e.seq}`);
    expected += 1;
  }
  if (expected - 1 !== headSeq) fail(`previous feed: entries end at ${expected - 1}; headSeq is ${headSeq}`);
  return { manifest, manifestBytes, entries, baseSeq, headSeq };
}

// ── Feed construction ────────────────────────────────────────────────────────────────────────

function buildPages(entries) {
  const buckets = new Map();
  for (const e of entries) {
    const b = Math.floor((e.seq - 1) / PAGE_SIZE);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(e);
  }
  return [...buckets.keys()].sort((a, b) => a - b).map((b) => {
    const chunk = buckets.get(b);
    const body = Buffer.from(JSON.stringify(chunk.map(canonicalEntry)));
    const sha256 = sha256Hex(body);
    const firstSeq = chunk[0].seq;
    return {
      file: `entries-${String(firstSeq).padStart(6, '0')}-${sha256.slice(0, 8)}.json`,
      firstSeq,
      lastSeq: chunk.at(-1).seq,
      sha256,
      size: body.length,
      body,
    };
  });
}

/**
 * Pure: the next feed from `previous` (readPreviousFeed's result, or null for the first
 * publication) and the merged drafts. Returns the manifest bytes, the pages and counts.
 */
export function buildFeed({ previous, merged, now }) {
  const nowIso = now.toISOString();
  const prevEntries = previous ? previous.entries : [];
  const prevHead = previous ? previous.headSeq : 0;
  // With every sequence since 1 still present, an id never seen before has had no revision.
  const fullHistory = !previous || previous.baseSeq === 1;

  const latest = new Map();
  for (const e of prevEntries) latest.set(e.id, e); // sorted by seq: the last one wins

  const emitted = [];
  let revoked = 0;
  let head = prevHead;
  const emit = (content, prev) => {
    head += 1;
    const revision = prev ? prev.revision + 1 : fullHistory ? 1 : head;
    if (revision > MAX_REVISION) fail(`revision for ${content.packageId} ${content.version} exceeds the maximum`);
    emitted.push(canonicalEntry({ ...content, id: entryId(content), revision, seq: head }));
  };

  const ids = [...new Set([...merged.keys(), ...latest.keys()])].sort(cmp);
  for (const id of ids) {
    const draft = merged.get(id);
    const prev = latest.get(id);
    if (draft) {
      if (draft.expiresAt <= nowIso) continue;
      if (!prev && draft.state === 'withdrawn') continue;
      if (prev && contentOf(prev) === contentOf(draft)) continue;
      emit(draft, prev);
    } else if (prev && prev.state === 'active' && prev.expiresAt > nowIso) {
      const { id: _i, revision: _r, seq: _s, ...content } = prev;
      emit({ ...content, state: 'withdrawn' }, prev);
      revoked += 1;
    }
  }

  const all = [...prevEntries, ...emitted];
  const latestAll = new Map();
  for (const e of all) latestAll.set(e.id, e);
  const liveSeqs = [...latestAll.values()].filter((e) => e.expiresAt > nowIso).map((e) => e.seq);
  const baseSeq = liveSeqs.length > 0 ? Math.min(...liveSeqs) : head + 1;
  const kept = all.filter((e) => e.seq >= baseSeq);
  const pages = buildPages(kept);
  const pageRecords = pages.map(({ body: _b, ...rec }) => rec);

  const unchanged = previous
    && previous.baseSeq === baseSeq
    && previous.headSeq === head
    && JSON.stringify(previous.manifest.pages) === JSON.stringify(pageRecords);
  const manifest = {
    schemaVersion: 1,
    feed: FEED_NAMESPACE,
    baseSeq,
    headSeq: head,
    generatedAt: unchanged ? previous.manifest.generatedAt : nowIso,
    pages: pageRecords,
  };
  return {
    manifestBytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
    pages,
    stats: { emitted: emitted.length, revoked, baseSeq, headSeq: head, pages: pages.length, unchanged: Boolean(unchanged) },
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { firstPublish: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${flag} needs a value`);
      i += 1;
      return v;
    };
    if (flag === '--exports') args.exports = value();
    else if (flag === '--previous') args.previous = value();
    else if (flag === '--out') args.out = value();
    else if (flag === '--now') args.now = value();
    else if (flag === '--first-publish') args.firstPublish = true;
    else fail(`unknown argument ${flag}`);
  }
  for (const req of ['exports', 'previous', 'out']) {
    if (!args[req]) fail(`usage: publish.mjs --exports <dir> --previous <dir> --out <dir> [--first-publish] [--now <iso>] (missing --${req})`);
  }
  return args;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  // The key is checked first, before any input is read.
  const rawKey = env[PRIVATE_KEY_ENV];
  if (!rawKey || !rawKey.trim()) fail(`${PRIVATE_KEY_ENV} is not set`);
  const privateKey = parsePrivateKey(rawKey);
  const derivedPublic = createPublicKey(privateKey);
  const listed = parsePublicKeyList(env[PUBLIC_KEYS_ENV]);

  const now = args.now ? new Date(checkIso(args.now, '--now', 'arguments')) : new Date();

  if (existsSync(args.out) && readdirSync(args.out).length > 0) fail('--out must not exist or must be empty');
  if (!existsSync(args.previous)) fail('--previous directory does not exist');
  if (!existsSync(args.exports)) fail('--exports directory does not exist');

  const previous = readPreviousFeed(args.previous, [derivedPublic, ...listed]);
  if (!previous && !args.firstPublish) fail('no previous feed; pass --first-publish only for the very first publication');
  if (previous && args.firstPublish) fail('--first-publish refused: a previous feed exists, and starting over would reset sequence numbers');

  const exportFiles = readdirSync(args.exports).filter((f) => f.endsWith('.json')).sort(cmp);
  if (exportFiles.length === 0) fail('no export files in --exports (a download failed?)');
  const draftLists = exportFiles.map((f) => parseExportFile(readFileSync(path.join(args.exports, f)), f));
  const merged = mergeDrafts(draftLists);

  const { manifestBytes, pages, stats } = buildFeed({ previous, merged, now });

  const signature = sign(null, manifestBytes, privateKey);
  if (!verifiesUnder(manifestBytes, signature, [derivedPublic])) fail('the new signature does not verify under the signing key');
  if (listed.length > 0 && !verifiesUnder(manifestBytes, signature, listed)) {
    fail(`the signing key does not match ${PUBLIC_KEYS_ENV}`);
  }

  mkdirSync(args.out, { recursive: true });
  for (const page of pages) writeFileSync(path.join(args.out, page.file), page.body);
  writeFileSync(path.join(args.out, 'manifest.json'), manifestBytes);
  writeFileSync(path.join(args.out, 'manifest.json.ed25519'), `${signature.toString('base64')}\n`);

  console.log(
    `patch advisory feed: ${exportFiles.length} export(s), ${stats.emitted} entr${stats.emitted === 1 ? 'y' : 'ies'} emitted `
    + `(${stats.revoked} withdrawn because no export lists them), baseSeq ${stats.baseSeq}, headSeq ${stats.headSeq}, `
    + `${stats.pages} page(s)${stats.unchanged ? ', manifest unchanged' : ''}`,
  );
  return stats;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    if (err instanceof PublishError) {
      console.error(`publish.mjs: ${err.message}`);
    } else {
      console.error('publish.mjs: unexpected error', err);
    }
    process.exitCode = 1;
  }
}
