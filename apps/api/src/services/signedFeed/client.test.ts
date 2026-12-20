/**
 * The generic signed-feed client (#14137, plan W5a Task 1, spec §10.3 and §10.4).
 *
 * This file does NOT mock `../urlSafety`: the SSRF-safe fetch runs for real, and only DNS and the
 * socket layer are stubbed (the same harness as releaseArtifactManifest.redirect.test.ts). Every
 * key pair is generated in memory for the run (see __fixtures__/testFeed.ts): test keys only.
 */
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.mock('../../db', () => ({ db: {}, assertOutsideHeldDbContext: vi.fn() }));

import { DEFAULT_USER_AGENT, __setLookupForTests } from '../urlSafety';
import { verifyManifestSignatureAgainstOfficialKeysOnly } from '../releaseArtifactManifest';
import { fetchSignedFeed, SIGNED_FEED_DEFAULT_MAX_MANIFEST_BYTES, type SignedFeedConfig } from './client';
import { buildTestFeed, generateTestKeyPair, signManifest, type TestFeed } from './__fixtures__/testFeed';

type Stubbed =
  | { status: number; headers?: Record<string, string>; body?: Buffer }
  | { networkError: string };

type Recorded = { protocol: 'http' | 'https'; host: string; path: string; method: string; headers: Record<string, unknown> };

function installRequestStub(handler: (req: Recorded) => Stubbed) {
  const requests: Recorded[] = [];
  const makeImpl = (protocol: 'http' | 'https') =>
    ((options: any, callback?: any) => {
      const recorded: Recorded = {
        protocol,
        host: String(options.host ?? options.hostname),
        path: String(options.path),
        method: String(options.method ?? 'GET'),
        headers: { ...(options.headers ?? {}) },
      };
      requests.push(recorded);
      const outcome = handler(recorded);
      const req = new EventEmitter() as any;
      req.write = vi.fn();
      req.destroy = vi.fn();
      req.setTimeout = vi.fn();
      req.end = vi.fn(() => {
        if ('networkError' in outcome) {
          req.emit('error', new Error(outcome.networkError));
          return;
        }
        const res = new EventEmitter() as any;
        res.statusCode = outcome.status;
        res.statusMessage = '';
        res.headers = outcome.headers ?? {};
        res.setEncoding = vi.fn();
        res.pause = vi.fn();
        res.resume = vi.fn();
        res.destroy = vi.fn();
        res.complete = true;
        callback?.(res);
        if (outcome.body) res.emit('data', outcome.body);
        res.emit('end');
      });
      return req;
    }) as any;
  const httpsSpy = vi.spyOn(https, 'request').mockImplementation(makeImpl('https'));
  const httpSpy = vi.spyOn(http, 'request').mockImplementation(makeImpl('http'));
  return { requests, restore: () => { httpsSpy.mockRestore(); httpSpy.mockRestore(); } };
}

const HOST = 'feed.example.com';
const BASE = `https://${HOST}/patch-advisories`;

const entrySchema = z.object({ seq: z.number().int().positive(), name: z.string() }).strict();
type Entry = z.infer<typeof entrySchema>;

const key = generateTestKeyPair();
const rotatedKey = generateTestKeyPair();

function config(overrides: Partial<SignedFeedConfig<Entry>> = {}): SignedFeedConfig<Entry> {
  return {
    namespace: 'patch-advisories',
    baseUrl: BASE,
    publicKeys: [key.publicKeyBase64],
    entrySchema,
    ...overrides,
  };
}

const entries = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ seq: from + i, name: `e${from + i}` }));

/** Serves a feed at BASE: manifest, signature and pages; everything else 404. */
function serve(feed: TestFeed, overrides: Record<string, Stubbed> = {}) {
  return installRequestStub((req) => {
    if (req.host !== HOST) return { status: 404 };
    const path = req.path.split('?')[0]!;
    if (overrides[path]) return overrides[path]!;
    if (path === '/patch-advisories/manifest.json') return { status: 200, body: feed.manifest };
    if (path === '/patch-advisories/manifest.json.ed25519') return { status: 200, body: feed.signature };
    const file = path.replace('/patch-advisories/', '');
    const page = feed.pages.get(file);
    return page ? { status: 200, body: page } : { status: 404 };
  });
}

const FRESH = { lastSeq: 0, lastManifestHash: null };

describe('fetchSignedFeed', () => {
  let stub: ReturnType<typeof installRequestStub> | undefined;

  beforeEach(() => {
    __setLookupForTests(async (hostname: string) =>
      hostname === 'private.example.com'
        ? [{ address: '10.0.0.5', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }]);
  });

  afterEach(() => {
    __setLookupForTests(null);
    stub?.restore();
    stub = undefined;
    vi.unstubAllEnvs();
  });

  it('applies a valid feed in sequence order and returns the new cursor', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 5), pageSize: 2 });
    stub = serve(feed);
    const result = await fetchSignedFeed(config(), FRESH);
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(result.cursor.lastSeq).toBe(5);
    expect(result.cursor.lastManifestHash).toBe(createHash('sha256').update(feed.manifest).digest('hex'));
  });

  it('sends a plain GET with no custom header and no query string', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 2) });
    stub = serve(feed);
    await fetchSignedFeed(config(), FRESH);
    expect(stub.requests.length).toBeGreaterThan(0);
    for (const req of stub.requests) {
      expect(req.method).toBe('GET');
      expect(req.path).not.toContain('?');
      // Only what the safe fetch helper always sends: Host, and its generic User-Agent (no
      // version, no instance identifier).
      const sent = Object.fromEntries(Object.entries(req.headers).map(([n, v]) => [n.toLowerCase(), v]));
      expect(Object.keys(sent).sort()).toEqual(['host', 'user-agent']);
      expect(sent['user-agent']).toBe(DEFAULT_USER_AGENT);
      expect(sent.host).toBe(HOST);
    }
  });

  it('fetches only pages past the cursor', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 6), pageSize: 2 });
    stub = serve(feed);
    const result = await fetchSignedFeed(config(), { lastSeq: 4, lastManifestHash: 'older' });
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.entries.map((e) => e.seq)).toEqual([5, 6]);
    const pagePaths = stub.requests.map((r) => r.path).filter((p) => p.includes('entries-'));
    expect(pagePaths).toHaveLength(1);
  });

  it('rejects a manifest with one flipped byte as bad_signature and fetches no page', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 2) });
    const tampered = Buffer.from(feed.manifest);
    const at = tampered.length - 2;
    tampered[at] = tampered[at]! ^ 0x01;
    stub = serve({ ...feed, manifest: tampered });
    const result = await fetchSignedFeed(config(), FRESH);
    expect(result).toMatchObject({ status: 'rejected', reason: 'bad_signature' });
    expect(stub.requests.some((r) => r.path.includes('entries-'))).toBe(false);
  });

  it('accepts a signature from the second key in the list (rotation)', async () => {
    const feed = buildTestFeed({ key: rotatedKey, entries: entries(1, 1) });
    stub = serve(feed);
    const result = await fetchSignedFeed(config({ publicKeys: [key.publicKeyBase64, rotatedKey.publicKeyBase64] }), FRESH);
    expect(result.status).toBe('applied');
  });

  it('refuses a feed signed with a release-signing key, and a release manifest signed with a feed key', async () => {
    const releaseKey = generateTestKeyPair();
    vi.stubEnv('RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS', releaseKey.publicKeyBase64);
    const feed = buildTestFeed({ key: releaseKey, entries: entries(1, 1) });
    stub = serve(feed);
    const result = await fetchSignedFeed(config(), FRESH);
    expect(result).toMatchObject({ status: 'rejected', reason: 'bad_signature' });

    // The other direction: a feed key never verifies a release manifest.
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', key.publicKeyBase64);
    const releaseManifest = '{"schemaVersion":1,"release":"v1.2.3"}';
    const signedByFeedKey = sign(null, Buffer.from(releaseManifest), key.privateKey).toString('base64');
    expect(verifyManifestSignatureAgainstOfficialKeysOnly(releaseManifest, signedByFeedKey)).toBe(false);
    const signedByReleaseKey = sign(null, Buffer.from(releaseManifest), releaseKey.privateKey).toString('base64');
    expect(verifyManifestSignatureAgainstOfficialKeysOnly(releaseManifest, signedByReleaseKey)).toBe(true);
  });

  it('rejects a signature that is not 64 bytes of base64', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 1) });
    stub = serve({ ...feed, signature: Buffer.from('AAAA') });
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'bad_signature' });
  });

  it('rejects a manifest signed for another feed namespace as schema', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 1), feed: 'verified-library' });
    stub = serve(feed);
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'schema' });
  });

  it('rejects a page whose bytes do not match its sha256 as hash_mismatch', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 2) });
    const [file, body] = [...feed.pages.entries()][0]!;
    const altered = Buffer.from(body.toString().replace('"e1"', '"eX"'));
    stub = serve(feed, { [`/patch-advisories/${file}`]: { status: 200, body: altered } });
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'hash_mismatch' });
  });

  it('refuses a page whose body is larger than its declared size, cutting the read at the size', async () => {
    // The sha256 matches the full body; only the signed size is smaller, so the size cap is what refuses it.
    const feed = buildTestFeed({ key, entries: entries(1, 2), mutate: (m) => { m.pages[0]!.size -= 1; } });
    stub = serve(feed);
    const result = await fetchSignedFeed(config(), FRESH);
    expect(result).toMatchObject({ status: 'rejected', reason: 'fetch_failed' });
    if (result.status !== 'rejected') return;
    expect(result.detail).toMatch(/maxBytes/);
  });

  it('refuses a page whose body is shorter than its declared size', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 2), mutate: (m) => { m.pages[0]!.size += 5; } });
    stub = serve(feed);
    const result = await fetchSignedFeed(config(), FRESH);
    expect(result).toMatchObject({ status: 'rejected', reason: 'hash_mismatch' });
    if (result.status !== 'rejected') return;
    expect(result.detail).toMatch(/declares size/);
  });

  it('refuses a key list holding a key that is not Ed25519, without a request', async () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecPem = publicKey.export({ format: 'pem', type: 'spki' }) as string;
    stub = installRequestStub(() => ({ status: 500 }));
    expect(await fetchSignedFeed(config({ publicKeys: [key.publicKeyBase64, ecPem] }), FRESH))
      .toMatchObject({ status: 'rejected', reason: 'bad_config', detail: 'feed public key 2 is not an Ed25519 key' });
    expect(stub.requests).toHaveLength(0);
  });

  it('rejects a missing sequence number as seq_gap', async () => {
    const feed = buildTestFeed({ key, entries: [...entries(1, 2), ...entries(4, 5)] });
    stub = serve(feed);
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'seq_gap' });
  });

  it('rejects a headSeq beyond the last entry served as seq_gap', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 3), headSeq: 4 });
    stub = serve(feed);
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'seq_gap' });
  });

  it('rejects a headSeq lower than the cursor as seq_regression', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 3) });
    stub = serve(feed);
    expect(await fetchSignedFeed(config(), { lastSeq: 7, lastManifestHash: 'older' }))
      .toMatchObject({ status: 'rejected', reason: 'seq_regression' });
  });

  it('starts at baseSeq when the cursor is below it', async () => {
    const feed = buildTestFeed({ key, entries: entries(10, 12), baseSeq: 10 });
    stub = serve(feed);
    const result = await fetchSignedFeed(config(), { lastSeq: 3, lastManifestHash: 'older' });
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.entries.map((e) => e.seq)).toEqual([10, 11, 12]);
    expect(result.cursor.lastSeq).toBe(12);
  });

  it('returns up_to_date for the same manifest twice', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 2) });
    stub = serve(feed);
    const first = await fetchSignedFeed(config(), FRESH);
    expect(first.status).toBe('applied');
    if (first.status !== 'applied') return;
    const before = stub.requests.length;
    expect(await fetchSignedFeed(config(), first.cursor)).toEqual({ status: 'up_to_date' });
    expect(stub.requests.slice(before).some((r) => r.path.includes('entries-'))).toBe(false);
  });

  it('rejects an entry that fails the entry schema, failing the whole fetch', async () => {
    const feed = buildTestFeed({ key, entries: [{ seq: 1, name: 'ok' }, { seq: 2, name: 'x', extra: true }] });
    stub = serve(feed);
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'schema' });
  });

  it('rejects an entry whose seq lies outside its page range as schema', async () => {
    const feed = buildTestFeed({
      key,
      entries: entries(1, 2),
      mutate: (m) => { m.pages[0]!.lastSeq = 1; },
    });
    stub = serve(feed);
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'schema' });
  });

  it('refuses a correctly signed manifest that names a page on another host or path', async () => {
    for (const file of [
      'https://private.example.com/entries.json',
      '//private.example.com/entries.json',
      '../other/entries-000001-aaaaaaaa.json',
      'sub/entries-000001-aaaaaaaa.json',
    ]) {
      const feed = buildTestFeed({ key, entries: entries(1, 1), mutate: (m) => { m.pages[0]!.file = file; } });
      stub = serve(feed);
      const result = await fetchSignedFeed(config(), FRESH);
      expect(result, file).toMatchObject({ status: 'rejected', reason: 'schema' });
      expect(stub.requests.every((r) => r.host === HOST)).toBe(true);
      expect(stub.requests.some((r) => r.path.includes('entries'))).toBe(false);
      stub.restore();
      stub = undefined;
    }
  });

  it('refuses a redirect to a private address and never dials it', async () => {
    stub = installRequestStub((req) => {
      if (req.host === HOST) return { status: 302, headers: { location: 'https://private.example.com/manifest.json' } };
      return { status: 200, body: Buffer.from('{}') };
    });
    const result = await fetchSignedFeed(config(), FRESH);
    expect(result).toMatchObject({ status: 'rejected', reason: 'fetch_failed' });
    expect(stub.requests.map((r) => r.host)).not.toContain('10.0.0.5');
    expect(stub.requests.map((r) => r.host)).not.toContain('private.example.com');
  });

  it('follows a redirect to a public host (release asset storage)', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 1) });
    stub = installRequestStub((req) => {
      if (req.host === HOST) return { status: 302, headers: { location: `https://objects.example.net${req.path}` } };
      const file = req.path.replace('/patch-advisories/', '');
      if (file === 'manifest.json') return { status: 200, body: feed.manifest };
      if (file === 'manifest.json.ed25519') return { status: 200, body: feed.signature };
      const page = feed.pages.get(file);
      return page ? { status: 200, body: page } : { status: 404 };
    });
    expect((await fetchSignedFeed(config(), FRESH)).status).toBe('applied');
  });

  it('returns fetch_failed for an unreachable URL', async () => {
    stub = installRequestStub(() => ({ networkError: 'connect ECONNREFUSED' }));
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'fetch_failed' });
  });

  it('returns fetch_failed for a non-2xx manifest response', async () => {
    stub = installRequestStub(() => ({ status: 404 }));
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'fetch_failed' });
  });

  it('returns fetch_failed for an oversized manifest', async () => {
    const big = Buffer.alloc(SIGNED_FEED_DEFAULT_MAX_MANIFEST_BYTES + 1, 0x20);
    stub = installRequestStub((req) => (req.path.endsWith('.ed25519')
      ? { status: 200, body: signManifest(big, key) }
      : { status: 200, body: big }));
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'fetch_failed' });
  });

  it('refuses a non-https base URL or an invalid key list without a request', async () => {
    stub = installRequestStub(() => ({ status: 500 }));
    expect(await fetchSignedFeed(config({ baseUrl: `http://${HOST}/feed` }), FRESH))
      .toMatchObject({ status: 'rejected', reason: 'bad_config' });
    expect(await fetchSignedFeed(config({ publicKeys: ['not-a-key'] }), FRESH))
      .toMatchObject({ status: 'rejected', reason: 'bad_config' });
    expect(await fetchSignedFeed(config({ publicKeys: [] }), FRESH))
      .toMatchObject({ status: 'rejected', reason: 'bad_config' });
    expect(stub.requests).toHaveLength(0);
  });

  it('verifies the exact bytes: re-serialized but equal JSON does not verify', async () => {
    const feed = buildTestFeed({ key, entries: entries(1, 1) });
    const pretty = Buffer.from(JSON.stringify(JSON.parse(feed.manifest.toString()), null, 2));
    stub = serve({ ...feed, manifest: pretty });
    expect(await fetchSignedFeed(config(), FRESH)).toMatchObject({ status: 'rejected', reason: 'bad_signature' });
  });

  it('accepts a PEM public key in the list', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pem = publicKey.export({ format: 'pem', type: 'spki' }) as string;
    const feed = buildTestFeed({ key: { privateKey, publicKeyBase64: '' }, entries: entries(1, 1) });
    stub = serve(feed);
    expect((await fetchSignedFeed(config({ publicKeys: [pem] }), FRESH)).status).toBe('applied');
  });
});
