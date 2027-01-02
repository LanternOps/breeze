// Tests for the patch advisory feed publisher (#14138, plan W5b Task 2).
// Every key pair is generated in memory for one test run: TEST KEYS ONLY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, verify, createPublicKey } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'publish.mjs');
const CHECK_SECRETS = path.join(HERE, 'check-secrets.sh');

const NOW = '2027-03-01T00:00:00.000Z';
const LATER = '2027-03-10T00:00:00.000Z';

function ed25519Key() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    privateDerB64: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicRawB64: spki.subarray(spki.length - 32).toString('base64'),
    publicKey,
  };
}

const KEY = ed25519Key();
const OTHER = ed25519Key();

function tmp() {
  return mkdtempSync(path.join(tmpdir(), 'paf-test-'));
}

function draft(overrides = {}) {
  return {
    source: 'winget',
    packageId: 'Zoom.Zoom',
    version: '6.4.1.1234',
    severity: 'removes_app',
    failureClass: null,
    state: 'active',
    issuedAt: '2027-02-20T09:00:00.000Z',
    expiresAt: '2027-03-20T09:00:00.000Z',
    ...overrides,
  };
}

function writeExport(dir, name, entries, extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, name),
    JSON.stringify({ schemaVersion: 1, generatedAt: '2027-02-28T00:00:00.000Z', entries, ...extra }),
  );
}

function run({ exports, previous, out, firstPublish = false, now = NOW, env = {}, key = KEY.privatePem }) {
  const args = [SCRIPT, '--exports', exports, '--previous', previous, '--out', out, '--now', now];
  if (firstPublish) args.push('--first-publish');
  const childEnv = { PATH: process.env.PATH };
  if (key !== null) childEnv.PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY = key;
  Object.assign(childEnv, env);
  const res = spawnSync(process.execPath, args, { env: childEnv, encoding: 'utf8' });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

function readFeed(dir) {
  const manifestBytes = readFileSync(path.join(dir, 'manifest.json'));
  const signature = readFileSync(path.join(dir, 'manifest.json.ed25519'), 'utf8');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const entries = [];
  for (const page of manifest.pages) {
    const body = readFileSync(path.join(dir, page.file));
    assert.equal(body.length, page.size);
    assert.equal(createHash('sha256').update(body).digest('hex'), page.sha256);
    entries.push(...JSON.parse(body.toString('utf8')));
  }
  return { manifestBytes, signature, manifest, entries };
}

/** A fresh workspace with one export and an empty previous dir, published once. */
function firstPublish(entries, opts = {}) {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  const out = path.join(root, 'out');
  mkdirSync(previous);
  writeExport(exports, 'region-a.json', entries);
  const res = run({ exports, previous, out, firstPublish: true, ...opts });
  return { root, exports, previous, out, res };
}

/** Run again using `prevOut` as the previous feed and a new export set. */
function republish(prevOut, exportsByFile, opts = {}) {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const out = path.join(root, 'out');
  mkdirSync(exports);
  for (const [name, entries] of Object.entries(exportsByFile)) writeExport(exports, name, entries);
  const res = run({ exports, previous: prevOut, out, ...opts });
  return { root, exports, out, res };
}

const idOf = (pkg, ver) =>
  createHash('sha256').update(`winget|${pkg.toLowerCase()}|${ver.toLowerCase()}`).digest('hex').slice(0, 32);

test('first publish from one export', () => {
  const { out, res } = firstPublish([
    draft(),
    draft({ packageId: 'Mozilla.Firefox', version: '130.0', severity: 'fails_to_install', failureClass: 'installer_failed', affectedFromVersions: ['129.0'] }),
  ]);
  assert.equal(res.code, 0, res.stderr);
  const { manifestBytes, signature, manifest, entries } = readFeed(out);
  assert.ok(verify(null, manifestBytes, KEY.publicKey, Buffer.from(signature.trim(), 'base64')));
  assert.match(signature, /\n$/);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.feed, 'patch-advisories');
  assert.equal(manifest.baseSeq, 1);
  assert.equal(manifest.headSeq, 2);
  assert.deepEqual(entries.map((e) => e.seq), [1, 2]);
  for (const e of entries) {
    assert.equal(e.revision, 1);
    assert.deepEqual(Object.keys(e).slice(0, 3), ['id', 'revision', 'seq']);
    assert.equal(e.id, idOf(e.packageId, e.version));
  }
  const ff = entries.find((e) => e.packageId === 'Mozilla.Firefox');
  assert.deepEqual(Object.keys(ff), ['id', 'revision', 'seq', 'source', 'packageId', 'version', 'severity', 'failureClass', 'affectedFromVersions', 'state', 'issuedAt', 'expiresAt']);
  const zoom = entries.find((e) => e.packageId === 'Zoom.Zoom');
  assert.ok(!('affectedFromVersions' in zoom));
  assert.match(manifest.pages[0].file, /^entries-000001-[0-9a-f]{8}\.json$/);
});

test('empty first publish: headSeq 0, baseSeq 1, no pages', () => {
  const { out, res } = firstPublish([]);
  assert.equal(res.code, 0, res.stderr);
  const { manifest } = readFeed(out);
  assert.equal(manifest.headSeq, 0);
  assert.equal(manifest.baseSeq, 1);
  assert.deepEqual(manifest.pages, []);
});

test('accepts a base64 PKCS8 DER private key', () => {
  const { res } = firstPublish([draft()], { key: KEY.privateDerB64 });
  assert.equal(res.code, 0, res.stderr);
});

test('a second run with no change writes an identical manifest and signature', () => {
  const first = firstPublish([draft()]);
  assert.equal(first.res.code, 0, first.res.stderr);
  const second = republish(first.out, { 'region-a.json': [draft()] }, { now: LATER });
  assert.equal(second.res.code, 0, second.res.stderr);
  assert.deepEqual(readFileSync(path.join(second.out, 'manifest.json')), readFileSync(path.join(first.out, 'manifest.json')));
  assert.equal(
    readFileSync(path.join(second.out, 'manifest.json.ed25519'), 'utf8'),
    readFileSync(path.join(first.out, 'manifest.json.ed25519'), 'utf8'),
  );
});

test('a changed expiry bumps revision and takes the next seq', () => {
  const first = firstPublish([draft(), draft({ packageId: 'Other.App' })]);
  assert.equal(first.res.code, 0, first.res.stderr);
  const second = republish(first.out, {
    'a.json': [draft({ expiresAt: '2027-03-25T09:00:00.000Z' }), draft({ packageId: 'Other.App' })],
  });
  assert.equal(second.res.code, 0, second.res.stderr);
  const { manifest, entries } = readFeed(second.out);
  assert.equal(manifest.headSeq, 3);
  assert.equal(manifest.baseSeq, 1);
  const last = entries.at(-1);
  assert.equal(last.seq, 3);
  assert.equal(last.revision, 2);
  assert.equal(last.packageId, 'Zoom.Zoom');
  assert.equal(last.expiresAt, '2027-03-25T09:00:00.000Z');
  assert.deepEqual(entries.map((e) => e.seq), [1, 2, 3]);
});

test('two exports merge: active beats withdrawn, later expiry, union of affectedFromVersions, removes_app beats fails_to_install', () => {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  const out = path.join(root, 'out');
  mkdirSync(previous);
  writeExport(exports, 'a.json', [
    draft({ severity: 'fails_to_install', failureClass: 'hash_mismatch', expiresAt: '2027-03-22T00:00:00.000Z', issuedAt: '2027-02-21T00:00:00.000Z', affectedFromVersions: ['6.3.0', '6.2.0'] }),
    draft({ packageId: 'Both.Withdrawn', state: 'withdrawn' }),
    draft({ packageId: 'Mixed.State', state: 'withdrawn', expiresAt: '2027-04-30T00:00:00.000Z' }),
  ]);
  writeExport(exports, 'b.json', [
    draft({ packageId: 'zoom.zoom', severity: 'removes_app', failureClass: null, expiresAt: '2027-03-21T00:00:00.000Z', issuedAt: '2027-02-19T00:00:00.000Z', affectedFromVersions: ['6.3.0', '6.1.0'] }),
    draft({ packageId: 'Mixed.State', state: 'active', expiresAt: '2027-03-15T00:00:00.000Z' }),
  ]);
  const res = run({ exports, previous, out, firstPublish: true });
  assert.equal(res.code, 0, res.stderr);
  const { entries } = readFeed(out);
  // Both.Withdrawn: withdrawn everywhere, never published before → nothing.
  assert.equal(entries.length, 2);
  const zoom = entries.find((e) => e.packageId.toLowerCase() === 'zoom.zoom');
  assert.equal(zoom.packageId, 'Zoom.Zoom'); // smallest string wins
  assert.equal(zoom.severity, 'removes_app');
  assert.equal(zoom.failureClass, null);
  assert.equal(zoom.expiresAt, '2027-03-22T00:00:00.000Z');
  assert.equal(zoom.issuedAt, '2027-02-19T00:00:00.000Z');
  assert.deepEqual(zoom.affectedFromVersions, ['6.1.0', '6.2.0', '6.3.0']);
  const mixed = entries.find((e) => e.packageId === 'Mixed.State');
  assert.equal(mixed.state, 'active');
  // Fields come from the active drafts only: the withdrawn draft's later expiry is not taken.
  assert.equal(mixed.expiresAt, '2027-03-15T00:00:00.000Z');
});

test('fails_to_install merge keeps the failure class of the latest-expiring draft', () => {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  const out = path.join(root, 'out');
  mkdirSync(previous);
  writeExport(exports, 'a.json', [draft({ severity: 'fails_to_install', failureClass: 'hash_mismatch', expiresAt: '2027-03-22T00:00:00.000Z' })]);
  writeExport(exports, 'b.json', [draft({ severity: 'fails_to_install', failureClass: 'installer_failed', expiresAt: '2027-03-25T00:00:00.000Z' })]);
  const res = run({ exports, previous, out, firstPublish: true });
  assert.equal(res.code, 0, res.stderr);
  const [e] = readFeed(out).entries;
  assert.equal(e.failureClass, 'installer_failed');
  assert.equal(e.expiresAt, '2027-03-25T00:00:00.000Z');
});

test('an expired entry leaves the feed and baseSeq rises; all expired → baseSeq = headSeq + 1, no pages', () => {
  const first = firstPublish([
    draft({ packageId: 'Short.Lived2', expiresAt: '2027-03-05T00:00:00.000Z' }),
    draft({ packageId: 'Long.Lived', expiresAt: '2027-04-20T00:00:00.000Z' }),
  ]);
  assert.equal(first.res.code, 0, first.res.stderr);
  const firstFeed = readFeed(first.out);
  const shortSeq = firstFeed.entries.find((e) => e.packageId === 'Short.Lived2').seq;
  const longSeq = firstFeed.entries.find((e) => e.packageId === 'Long.Lived').seq;
  const exportsNow = [
    draft({ packageId: 'Short.Lived2', expiresAt: '2027-03-05T00:00:00.000Z' }),
    draft({ packageId: 'Long.Lived', expiresAt: '2027-04-20T00:00:00.000Z' }),
  ];
  const second = republish(first.out, { 'a.json': exportsNow }, { now: LATER });
  assert.equal(second.res.code, 0, second.res.stderr);
  const { manifest, entries } = readFeed(second.out);
  assert.equal(manifest.headSeq, 2);
  // Short.Lived2's id sorts first, so it holds seq 1 and its expiry frees the low end.
  assert.ok(shortSeq < longSeq);
  assert.equal(manifest.baseSeq, longSeq);
  assert.deepEqual(entries.map((e) => e.packageId), ['Long.Lived']);
  const third = republish(second.out, { 'a.json': exportsNow }, { now: '2027-05-01T00:00:00.000Z' });
  assert.equal(third.res.code, 0, third.res.stderr);
  const thirdFeed = readFeed(third.out);
  assert.equal(thirdFeed.manifest.headSeq, 2);
  assert.equal(thirdFeed.manifest.baseSeq, 3);
  assert.deepEqual(thirdFeed.manifest.pages, []);
});

test('a revived id after compaction gets a revision above any it had before', () => {
  const first = firstPublish([draft({ expiresAt: '2027-03-05T00:00:00.000Z' })]);
  assert.equal(first.res.code, 0, first.res.stderr);
  const second = republish(first.out, { 'a.json': [] }, { now: LATER });
  assert.equal(second.res.code, 0, second.res.stderr);
  assert.equal(readFeed(second.out).manifest.baseSeq, 2);
  const third = republish(second.out, { 'a.json': [draft({ expiresAt: '2027-04-30T00:00:00.000Z' })] }, { now: LATER });
  assert.equal(third.res.code, 0, third.res.stderr);
  const { entries } = readFeed(third.out);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].seq, 2);
  assert.ok(entries[0].revision > 1, `revision ${entries[0].revision} must exceed the compacted revision 1`);
});

test('revoking approval (entry gone from every export) emits a withdrawn entry', () => {
  const first = firstPublish([draft(), draft({ packageId: 'Keep.Me' })]);
  assert.equal(first.res.code, 0, first.res.stderr);
  const second = republish(first.out, { 'a.json': [draft({ packageId: 'Keep.Me' })] });
  assert.equal(second.res.code, 0, second.res.stderr);
  const { manifest, entries } = readFeed(second.out);
  assert.equal(manifest.headSeq, 3);
  const last = entries.at(-1);
  assert.equal(last.packageId, 'Zoom.Zoom');
  assert.equal(last.state, 'withdrawn');
  assert.equal(last.revision, 2);
  assert.equal(last.expiresAt, draft().expiresAt);
  // A third run with the same exports changes nothing.
  const third = republish(second.out, { 'a.json': [draft({ packageId: 'Keep.Me' })] });
  assert.equal(third.res.code, 0, third.res.stderr);
  assert.deepEqual(readFileSync(path.join(third.out, 'manifest.json')), readFileSync(path.join(second.out, 'manifest.json')));
});

test('a withdrawn draft with no previous entry emits nothing', () => {
  const { out, res } = firstPublish([draft({ state: 'withdrawn' })]);
  assert.equal(res.code, 0, res.stderr);
  const { manifest } = readFeed(out);
  assert.equal(manifest.headSeq, 0);
});

test('an approved entry later withdrawn is published as withdrawn', () => {
  const first = firstPublish([draft()]);
  const second = republish(first.out, { 'a.json': [draft({ state: 'withdrawn' })] });
  assert.equal(second.res.code, 0, second.res.stderr);
  const last = readFeed(second.out).entries.at(-1);
  assert.equal(last.state, 'withdrawn');
  assert.equal(last.seq, 2);
  assert.equal(last.revision, 2);
});

function expectRejected(entriesOrFile, pattern, extraTop = {}) {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  const out = path.join(root, 'out');
  mkdirSync(previous);
  writeExport(exports, 'bad-region.json', entriesOrFile, extraTop);
  const res = run({ exports, previous, out, firstPublish: true });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /bad-region\.json/);
  if (pattern) assert.match(res.stderr, pattern);
  assert.ok(!existsSync(out), 'nothing may be written to --out');
  return res;
}

test('an export with an extra top-level key is rejected', () => {
  expectRejected([draft()], /instance/, { instance: 'x' });
});

test('an export entry with an extra key is rejected, not passed through', () => {
  expectRejected([{ ...draft(), orgName: 'Acme Dental' }], /orgName/);
  expectRejected([{ ...draft(), id: 'a'.repeat(32) }], /id/);
});

test('a uuid-valued or malformed packageId is rejected', () => {
  expectRejected([draft({ packageId: '3f2b8c1e-9a4d-4c7b-8e2f-1a2b3c4d5e6f' })], /packageId/);
  expectRejected([draft({ packageId: '../etc/passwd' })], /packageId/);
  expectRejected([draft({ version: 'x'.repeat(65) })], /version/);
});

test('bad values are rejected', () => {
  expectRejected([draft({ severity: 'catastrophic' })], /severity/);
  expectRejected([draft({ failureClass: 'gremlins' })], /failureClass/);
  expectRejected([draft({ state: 'candidate' })], /state/);
  expectRejected([draft({ expiresAt: 'tomorrow' })], /expiresAt/);
  expectRejected([draft({ affectedFromVersions: [] })], /affectedFromVersions/);
  expectRejected([draft({ affectedFromVersions: Array.from({ length: 11 }, (_, i) => `1.${i}`) })], /affectedFromVersions/);
  expectRejected([draft({ affectedFromVersions: ['1.0', '1.0'] })], /affectedFromVersions/);
  expectRejected([draft(), draft({ packageId: 'ZOOM.ZOOM' })], /duplicate/i);
  expectRejected([draft()], /schemaVersion/, { schemaVersion: 2 });
  expectRejected({ not: 'an array' }, /entries/);
});

test('zero export files is rejected', () => {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  mkdirSync(exports);
  mkdirSync(previous);
  const res = run({ exports, previous, out: path.join(root, 'out'), firstPublish: true });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /no export/i);
});

test('missing private key env → non-zero before reading any input', () => {
  const root = tmp();
  const res = run({
    exports: path.join(root, 'does-not-exist'),
    previous: path.join(root, 'nor-this'),
    out: path.join(root, 'out'),
    firstPublish: true,
    key: null,
  });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY is not set/);
  assert.doesNotMatch(res.stderr, /does-not-exist|ENOENT/);
});

test('an unparsable private key is refused without printing it', () => {
  const { res, out } = firstPublish([draft()], { key: 'not-a-key-SECRETVALUE' });
  assert.notEqual(res.code, 0);
  assert.doesNotMatch(res.stderr + res.stdout, /SECRETVALUE/);
  assert.ok(!existsSync(out));
});

test('a non-Ed25519 private key is refused', () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { res, out } = firstPublish([draft()], { key: privateKey.export({ format: 'pem', type: 'pkcs8' }) });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /Ed25519/);
  assert.ok(!existsSync(out));
});

test('a private key that fails to verify against PATCH_ADVISORY_FEED_PUBLIC_KEYS is refused and writes nothing', () => {
  const { res, out } = firstPublish([draft()], { env: { PATCH_ADVISORY_FEED_PUBLIC_KEYS: OTHER.publicRawB64 } });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /does not match PATCH_ADVISORY_FEED_PUBLIC_KEYS/);
  assert.ok(!existsSync(out));
});

test('a matching PATCH_ADVISORY_FEED_PUBLIC_KEYS (among others) is accepted', () => {
  const { res } = firstPublish([draft()], { env: { PATCH_ADVISORY_FEED_PUBLIC_KEYS: `${OTHER.publicRawB64}, ${KEY.publicRawB64}` } });
  assert.equal(res.code, 0, res.stderr);
});

test('an invalid PATCH_ADVISORY_FEED_PUBLIC_KEYS entry is refused', () => {
  const { res } = firstPublish([draft()], { env: { PATCH_ADVISORY_FEED_PUBLIC_KEYS: `${KEY.publicRawB64},garbage` } });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /PATCH_ADVISORY_FEED_PUBLIC_KEYS/);
});

test('a tampered previous page is refused', () => {
  const first = firstPublish([draft()]);
  const prev = path.join(tmp(), 'prev');
  cpSync(first.out, prev, { recursive: true });
  const page = readdirSync(prev).find((f) => f.startsWith('entries-'));
  const body = readFileSync(path.join(prev, page), 'utf8');
  writeFileSync(path.join(prev, page), body.replace('removes_app', 'removes_ap_'));
  const second = republish(prev, { 'a.json': [draft()] });
  assert.notEqual(second.res.code, 0);
  assert.match(second.res.stderr, /sha256|size/);
  assert.ok(!existsSync(second.out));
});

test('a previous manifest signed by another key is refused; listing that key allows rotation', () => {
  const first = firstPublish([draft()], { key: OTHER.privatePem });
  assert.equal(first.res.code, 0, first.res.stderr);
  const refused = republish(first.out, { 'a.json': [draft()] });
  assert.notEqual(refused.res.code, 0);
  assert.match(refused.res.stderr, /previous manifest signature/);
  assert.ok(!existsSync(refused.out));
  const rotated = republish(first.out, { 'a.json': [draft({ expiresAt: '2027-03-25T09:00:00.000Z' })] }, {
    env: { PATCH_ADVISORY_FEED_PUBLIC_KEYS: `${OTHER.publicRawB64},${KEY.publicRawB64}` },
  });
  assert.equal(rotated.res.code, 0, rotated.res.stderr);
  const { manifestBytes, signature, entries } = readFeed(rotated.out);
  assert.ok(verify(null, manifestBytes, KEY.publicKey, Buffer.from(signature.trim(), 'base64')));
  assert.equal(entries.at(-1).revision, 2);
});

test('previous present + --first-publish is refused', () => {
  const first = firstPublish([draft()]);
  const second = republish(first.out, { 'a.json': [draft()] }, { firstPublish: true });
  assert.notEqual(second.res.code, 0);
  assert.match(second.res.stderr, /first-publish/);
});

test('no previous feed without --first-publish is refused', () => {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  mkdirSync(previous);
  writeExport(exports, 'a.json', [draft()]);
  const res = run({ exports, previous, out: path.join(root, 'out') });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /no previous feed/);
});

test('a non-empty --out is refused', () => {
  const root = tmp();
  const exports = path.join(root, 'exports');
  const previous = path.join(root, 'previous');
  const out = path.join(root, 'out');
  mkdirSync(previous);
  mkdirSync(out);
  writeFileSync(path.join(out, 'stale.json'), '{}');
  writeExport(exports, 'a.json', [draft()]);
  const res = run({ exports, previous, out, firstPublish: true });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /--out/);
});

test('many entries span pages of at most 200, with contiguous sequences', () => {
  const entries = Array.from({ length: 450 }, (_, i) => draft({ packageId: `Vendor.App${i}` }));
  const { out, res } = firstPublish(entries);
  assert.equal(res.code, 0, res.stderr);
  const { manifest, entries: got } = readFeed(out);
  assert.equal(manifest.pages.length, 3);
  assert.ok(manifest.pages.every((p) => p.lastSeq - p.firstSeq < 200));
  assert.deepEqual(got.map((e) => e.seq), Array.from({ length: 450 }, (_, i) => i + 1));
});

test('the script reads no release-signing variable and imports only node: modules', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(src, /RELEASE_MANIFEST/);
  const imports = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gmu)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const spec of imports) assert.match(spec, /^node:/, `import ${spec}`);
  assert.doesNotMatch(src, /\brequire\(|\bfetch\(|node:https?['"]|node:net['"]/);
});

test('exported constants match the contract', async () => {
  const mod = await import(SCRIPT);
  assert.equal(mod.FEED_NAMESPACE, 'patch-advisories');
  assert.equal(mod.PAGE_SIZE, 200);
  assert.equal(mod.MAX_AFFECTED_FROM_VERSIONS, 10);
  assert.deepEqual([...mod.SEVERITIES], ['removes_app', 'fails_to_install']);
  assert.equal(mod.FAILURE_CLASSES.length, 11);
  assert.ok(mod.PACKAGE_ID_PATTERN instanceof RegExp);
  assert.ok(mod.VERSION_PATTERN instanceof RegExp);
});

test('an entry withdrawn and then approved again is published active, with the next revision', () => {
  const first = firstPublish([draft()]);
  const second = republish(first.out, { 'a.json': [draft({ state: 'withdrawn' })] });
  assert.equal(second.res.code, 0, second.res.stderr);
  const third = republish(second.out, { 'a.json': [draft()] });
  assert.equal(third.res.code, 0, third.res.stderr);
  const last = readFeed(third.out).entries.at(-1);
  assert.deepEqual([last.seq, last.revision, last.state], [3, 3, 'active']);
});

// ── check-secrets.sh ────────────────────────────────────────────────────

const ALL_SET = {
  PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY: 'SECRET-private-key-value',
  PATCH_ADVISORY_EXPORT_URLS: 'https://one.invalid/export\nhttps://two.invalid/export',
  PATCH_ADVISORY_EXPORT_TOKEN: 'SECRET-token-value-at-least-32-characters',
  PATCH_ADVISORY_FEED_PUBLIC_KEYS: 'public-key-value',
};

function checkSecrets(env) {
  const res = spawnSync('bash', [CHECK_SECRETS], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  return { code: res.status, out: res.stdout + res.stderr };
}

test('check-secrets: all set → 0', () => {
  const res = checkSecrets(ALL_SET);
  assert.equal(res.code, 0, res.out);
  assert.doesNotMatch(res.out, /SECRET|invalid/);
});

for (const name of Object.keys(ALL_SET)) {
  test(`check-secrets: missing ${name} → 1, named, no value printed`, () => {
    const env = { ...ALL_SET };
    delete env[name];
    const res = checkSecrets(env);
    assert.equal(res.code, 1);
    assert.match(res.out, new RegExp(`::error::${name} is not set`));
    assert.doesNotMatch(res.out, /SECRET|\.invalid/);
  });
  test(`check-secrets: empty ${name} → 1`, () => {
    const res = checkSecrets({ ...ALL_SET, [name]: '' });
    assert.equal(res.code, 1);
    assert.match(res.out, new RegExp(name));
  });
}

test('check-secrets: a non-https export URL line → 1 without echoing it', () => {
  const res = checkSecrets({ ...ALL_SET, PATCH_ADVISORY_EXPORT_URLS: 'https://one.invalid/export\nhttp://plain.invalid/export' });
  assert.equal(res.code, 1);
  assert.match(res.out, /line 2/);
  assert.doesNotMatch(res.out, /plain\.invalid|one\.invalid|SECRET/);
});

test('check-secrets: an export token shorter than 32 characters → 1 without printing it', () => {
  const res = checkSecrets({ ...ALL_SET, PATCH_ADVISORY_EXPORT_TOKEN: 'SECRET-short' });
  assert.equal(res.code, 1);
  assert.match(res.out, /PATCH_ADVISORY_EXPORT_TOKEN is shorter than 32 characters/);
  assert.doesNotMatch(res.out, /SECRET/);
});

test('check-secrets: blank lines in the export URL list are ignored', () => {
  const res = checkSecrets({ ...ALL_SET, PATCH_ADVISORY_EXPORT_URLS: '\nhttps://one.invalid/export\n\n' });
  assert.equal(res.code, 0, res.out);
});
