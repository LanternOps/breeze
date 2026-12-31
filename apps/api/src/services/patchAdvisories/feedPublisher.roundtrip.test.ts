/**
 * Publisher → consumer round trip (#14138, plan W5b Task 2 Step 1): the feed that
 * scripts/patch-advisory-feed/publish.mjs writes is read by the W5a client `fetchSignedFeed`,
 * unchanged, with the real `feedEntrySchema`.
 *
 * The script runs as a child process (as the workflow runs it), on export files built by the API's
 * own serializer (`toFeedEntryDraft`). The SSRF-safe fetch runs for real; only DNS and the socket
 * layer are stubbed and serve the script's output directory (the harness of
 * services/signedFeed/client.test.ts). Every key pair is generated in memory for this run: test
 * keys only.
 *
 * Also guards the copies the script keeps of shared constants (it may import nothing from the repo).
 */
import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OUTCOME_FAILURE_CLASSES, PROVIDER_PACKAGE_ID_PATTERN, PROVIDER_VERSION_PATTERN } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {}, assertOutsideHeldDbContext: vi.fn() }));

import { __setLookupForTests } from '../urlSafety';
import { fetchSignedFeed, type SignedFeedCursor } from '../signedFeed/client';
import { feedEntrySchema } from './feedApply';
import { PATCH_ADVISORY_FEED_NAMESPACE } from './feedConfig';
import { MAX_AFFECTED_FROM_VERSIONS, toFeedEntryDraft, type ExportableAdvisoryRow } from './feedEntry';
import { PATCH_ADVISORY_SEVERITIES } from '../../db/schema/patchAdvisories';

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/patch-advisory-feed/publish.mjs');
const HOST = 'feed.example.com';
const BASE = `https://${HOST}/patch-advisories/`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2027-01-01T00:00:00.000Z');

type Stubbed = { status: number; body?: Buffer };

/** Serves `dir` at BASE through stubbed sockets; everything else 404. */
function serveDir(dir: string) {
  const handler = (host: string, reqPath: string): Stubbed => {
    if (host !== HOST || !reqPath.startsWith('/patch-advisories/')) return { status: 404 };
    const file = reqPath.slice('/patch-advisories/'.length);
    if (!readdirSync(dir).includes(file)) return { status: 404 };
    return { status: 200, body: readFileSync(path.join(dir, file)) };
  };
  const makeImpl = () =>
    ((options: any, callback?: any) => {
      const outcome = handler(String(options.host ?? options.hostname), String(options.path));
      const req = new EventEmitter() as any;
      req.write = vi.fn();
      req.destroy = vi.fn();
      req.setTimeout = vi.fn();
      req.end = vi.fn(() => {
        const res = new EventEmitter() as any;
        res.statusCode = outcome.status;
        res.statusMessage = '';
        res.headers = {};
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
  const httpsSpy = vi.spyOn(https, 'request').mockImplementation(makeImpl());
  const httpSpy = vi.spyOn(http, 'request').mockImplementation(makeImpl());
  return () => { httpsSpy.mockRestore(); httpSpy.mockRestore(); };
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
const PUBLIC_RAW = spki.subarray(spki.length - 32).toString('base64');

const work = mkdtempSync(path.join(tmpdir(), 'feed-roundtrip-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
let dirCount = 0;
const freshDir = (label: string) => {
  dirCount += 1;
  const dir = path.join(work, `${dirCount}-${label}`);
  mkdirSync(dir);
  return dir;
};

function row(overrides: Partial<ExportableAdvisoryRow> = {}): ExportableAdvisoryRow {
  return {
    source: 'winget', package_id: 'Zoom.Zoom', version: '6.4.1.1234', severity: 'removes_app', failure_class: null,
    state: 'active', first_flagged_at: new Date(NOW.getTime() - 3 * DAY), activated_at: new Date(NOW.getTime() - 2 * DAY),
    expires_at: new Date(NOW.getTime() + 20 * DAY), ...overrides,
  };
}

function writeExport(rows: Array<[ExportableAdvisoryRow, string[]]>): string {
  const dir = freshDir('exports');
  const body = { schemaVersion: 1, generatedAt: NOW.toISOString(), entries: rows.map(([r, from]) => toFeedEntryDraft(r, from)) };
  writeFileSync(path.join(dir, 'region-a.json'), JSON.stringify(body));
  return dir;
}

function publish(exportsDir: string, previous: string | null) {
  const out = freshDir('out');
  rmSync(out, { recursive: true });
  const prev = previous ?? freshDir('empty-previous');
  const args = [SCRIPT, '--exports', exportsDir, '--previous', prev, '--out', out, '--now', NOW.toISOString()];
  if (!previous) args.push('--first-publish');
  const res = spawnSync(process.execPath, args, {
    env: { PATH: process.env.PATH, PATCH_ADVISORY_FEED_ED25519_PRIVATE_KEY: PRIVATE_PEM, PATCH_ADVISORY_FEED_PUBLIC_KEYS: PUBLIC_RAW },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`publish.mjs exited ${res.status}: ${res.stderr}`);
  return out;
}

/** What the workflow does: the release holds the previous assets, plus everything the run wrote. */
function release(previous: string | null, out: string): string {
  const dir = freshDir('release');
  if (previous) cpSync(previous, dir, { recursive: true });
  cpSync(out, dir, { recursive: true });
  return dir;
}

const config = () => ({
  namespace: PATCH_ADVISORY_FEED_NAMESPACE, baseUrl: BASE, publicKeys: [PUBLIC_RAW], entrySchema: feedEntrySchema,
});

describe('publish.mjs output through fetchSignedFeed', () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    __setLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
  });
  afterEach(() => {
    __setLookupForTests(null);
    restore?.();
    restore = undefined;
  });

  it('first publish applies; a changed entry applies as a new revision; an unchanged run is up_to_date', async () => {
    const firefox = row({ package_id: 'Mozilla.Firefox', version: '128.0.1', severity: 'fails_to_install', failure_class: 'installer_failed' });
    const out1 = publish(writeExport([[row(), ['6.3.9.1100', '6.3.8']], [firefox, []]]), null);
    const rel1 = release(null, out1);
    restore = serveDir(rel1);
    const first = await fetchSignedFeed(config(), { lastSeq: 0, lastManifestHash: null });
    restore();
    expect(first.status).toBe('applied');
    if (first.status !== 'applied') return;
    expect(first.entries).toHaveLength(2);
    expect(first.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(first.entries.every((e) => e.revision === 1)).toBe(true);
    const zoom = first.entries.find((e) => e.packageId === 'Zoom.Zoom')!;
    expect(zoom).toMatchObject({
      source: 'winget', version: '6.4.1.1234', severity: 'removes_app', failureClass: null, state: 'active',
      affectedFromVersions: ['6.3.8', '6.3.9.1100'],
    });
    const ff = first.entries.find((e) => e.packageId === 'Mozilla.Firefox')!;
    expect(ff.failureClass).toBe('installer_failed');
    expect('affectedFromVersions' in ff).toBe(false);

    // The Zoom advisory's expiry moves: one new entry, revision 2, the next sequence.
    const later = row({ expires_at: new Date(NOW.getTime() + 25 * DAY) });
    const out2 = publish(writeExport([[later, ['6.3.9.1100', '6.3.8']], [firefox, []]]), rel1);
    const rel2 = release(rel1, out2);
    restore = serveDir(rel2);
    const second = await fetchSignedFeed(config(), first.cursor);
    restore();
    expect(second.status).toBe('applied');
    if (second.status !== 'applied') return;
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0]).toMatchObject({ id: zoom.id, revision: 2, seq: 3, expiresAt: later.expires_at instanceof Date ? later.expires_at.toISOString() : '' });

    // Nothing changed: identical manifest bytes, so the consumer is up to date.
    const out3 = publish(writeExport([[later, ['6.3.9.1100', '6.3.8']], [firefox, []]]), rel2);
    expect(readFileSync(path.join(out3, 'manifest.json'))).toEqual(readFileSync(path.join(out2, 'manifest.json')));
    expect(readFileSync(path.join(out3, 'manifest.json.ed25519'))).toEqual(readFileSync(path.join(out2, 'manifest.json.ed25519')));
    restore = serveDir(release(rel2, out3));
    expect((await fetchSignedFeed(config(), second.cursor as SignedFeedCursor)).status).toBe('up_to_date');
  });

  it('a withdrawn advisory reaches a consumer as a withdrawal; a fresh consumer starts past the superseded entry', async () => {
    const out1 = publish(writeExport([[row(), []]]), null);
    const rel1 = release(null, out1);
    restore = serveDir(rel1);
    const first = await fetchSignedFeed(config(), { lastSeq: 0, lastManifestHash: null });
    restore();
    expect(first.status).toBe('applied');
    if (first.status !== 'applied') return;

    const out2 = publish(writeExport([[row({ state: 'withdrawn' }), []]]), rel1);
    const rel2 = release(rel1, out2);
    restore = serveDir(rel2);
    const next = await fetchSignedFeed(config(), first.cursor);
    expect(next.status).toBe('applied');
    if (next.status !== 'applied') return;
    expect(next.entries.map((e) => [e.seq, e.revision, e.state])).toEqual([[2, 2, 'withdrawn']]);

    // seq 1 is superseded, so the feed now starts at baseSeq 2 and a new consumer reads only that.
    const manifest = JSON.parse(readFileSync(path.join(out2, 'manifest.json'), 'utf8'));
    expect([manifest.baseSeq, manifest.headSeq]).toEqual([2, 2]);
    const fresh = await fetchSignedFeed(config(), { lastSeq: 0, lastManifestHash: null });
    expect(fresh.status === 'applied' && fresh.entries.map((e) => e.seq)).toEqual([2]);
  });

  it('the feed is refused under a key the consumer does not trust', async () => {
    const out = publish(writeExport([[row(), []]]), null);
    restore = serveDir(release(null, out));
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
    const result = await fetchSignedFeed({ ...config(), publicKeys: [other.subarray(other.length - 32).toString('base64')] }, { lastSeq: 0, lastManifestHash: null });
    expect(result).toMatchObject({ status: 'rejected', reason: 'bad_signature' });
  });
});

describe('publish.mjs copies of shared constants', () => {
  it('match the TypeScript sources', () => {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const m = await import(${JSON.stringify(new URL(`file://${SCRIPT}`).href)});
      console.log(JSON.stringify({
        ns: m.FEED_NAMESPACE, max: m.MAX_AFFECTED_FROM_VERSIONS, pkg: m.PACKAGE_ID_PATTERN.source,
        ver: m.VERSION_PATTERN.source, sev: m.SEVERITIES, fc: m.FAILURE_CLASSES,
      }));
    `], { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    const c = JSON.parse(res.stdout);
    expect(c.ns).toBe(PATCH_ADVISORY_FEED_NAMESPACE);
    expect(c.max).toBe(MAX_AFFECTED_FROM_VERSIONS);
    expect(c.pkg).toBe(PROVIDER_PACKAGE_ID_PATTERN.source);
    expect(c.ver).toBe(PROVIDER_VERSION_PATTERN.source);
    expect(c.sev).toEqual([...PATCH_ADVISORY_SEVERITIES]);
    expect(c.fc).toEqual([...OUTCOME_FAILURE_CLASSES]);
  });
});
