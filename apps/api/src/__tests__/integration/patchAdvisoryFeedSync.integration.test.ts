/**
 * #14137 (W5a Task 3): the signed patch advisory feed sync against real PostgreSQL.
 *
 * The end-to-end case runs the real client (signature, pages, sequence) through the real SSRF-safe
 * fetch, with only DNS and the socket layer stubbed, and a feed signed by an in-memory TEST key
 * (services/signedFeed/__fixtures__/testFeed.ts). The other cases inject the fetch result so each
 * apply rule is tested on its own. Proves:
 *   - a valid feed creates `active` rows with origin `feed`, advances the cursor, and the resolver
 *     enforces them like an automatic hold;
 *   - re-applying is idempotent; an unknown package and an expired entry are skipped while the
 *     cursor still advances;
 *   - a rejected fetch changes no advisory row, keeps the cursor, stores the error and alerts once
 *     across two runs (and again when the error text changes);
 *   - a feed entry promotes a local candidate; an instance row keeps its live `removes_app` and its
 *     later expiry;
 *   - a feed withdrawal never withdraws an instance-origin row; it withdraws a feed row, and a higher
 *     revision brings that row back; a row a platform admin withdrew stays withdrawn;
 *   - `feed_revision` only moves up;
 *   - a cursor that moved while this run was fetching applies nothing;
 *   - an alert that was not delivered is retried on the next run;
 *   - a database failure partway through a batch rolls back every entry and the cursor, and is
 *     recorded and alerted as `apply_failed`;
 *   - a candidate the aggregator brought back after a platform admin's withdrawal is not promoted;
 *   - one batch holding two revisions of the same entry ends at the higher one.
 */
import './setup';

import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { patchAdvisories, signedFeedCursors, wingetPackageIndex } from '../../db/schema';
import { FEED_WITHDRAWAL_REASON, applyFeedEntries, type FeedEntry } from '../../services/patchAdvisories/feedApply';
import { runPatchAdvisoryFeedSync } from '../../services/patchAdvisories/feedSync';
import type { SignedFeedResult } from '../../services/signedFeed/client';
import { buildTestFeed, generateTestKeyPair } from '../../services/signedFeed/__fixtures__/testFeed';
import { __setLookupForTests } from '../../services/urlSafety';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const DAY = 24 * 60 * 60 * 1000;
const FEED_HOST = 'feed.example.com';
const FEED_URL = `https://${FEED_HOST}/patch-advisories`;
const INDEXED = ['Zoom.Zoom', 'Mozilla.Firefox'];
const HASH = 'a'.repeat(64);

beforeEach(async () => {
  await getTestDb().delete(wingetPackageIndex).where(inArray(wingetPackageIndex.packageId, INDEXED));
  for (const packageId of INDEXED) {
    await getTestDb().insert(wingetPackageIndex).values({
      packageId,
      vendorSegment: packageId.split('.')[0]!,
      nameSegment: packageId.split('.')[1]!,
      syncedCommitSha: 'test',
    }).onConflictDoNothing();
  }
  vi.stubEnv('PATCH_ADVISORY_FEED_URL', FEED_URL);
  vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', 'AAAA');
  vi.stubEnv('PATCH_ADVISORY_FEED_ENABLED', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __setLookupForTests(null);
});

let seqCounter = 0;
function entry(fields: Partial<FeedEntry> = {}): FeedEntry {
  seqCounter += 1;
  return {
    id: `${'0'.repeat(31)}${(seqCounter % 16).toString(16)}`,
    revision: 1,
    seq: seqCounter,
    source: 'winget',
    packageId: 'Zoom.Zoom',
    version: '6.4.1',
    severity: 'removes_app',
    failureClass: null,
    state: 'active',
    issuedAt: new Date(Date.now() - DAY).toISOString(),
    expiresAt: new Date(Date.now() + 20 * DAY).toISOString(),
    ...fields,
  };
}

const applied = (entries: FeedEntry[], lastSeq: number, hash = HASH): SignedFeedResult<FeedEntry> => ({
  status: 'applied',
  entries,
  cursor: { lastSeq, lastManifestHash: hash },
});

async function rows() {
  return withSystemDbAccessContext(() => db.select().from(patchAdvisories).orderBy(patchAdvisories.version));
}

async function cursorRow() {
  const [row] = await withSystemDbAccessContext(() => db.select().from(signedFeedCursors));
  return row;
}

async function insertAdvisory(fields: Partial<typeof patchAdvisories.$inferInsert>) {
  const [row] = await withSystemDbAccessContext(() => db.insert(patchAdvisories).values({
    origin: 'instance',
    source: 'winget',
    packageId: 'Zoom.Zoom',
    version: '6.4.1',
    severity: 'fails_to_install',
    failureClass: 'installer_failed',
    state: 'candidate',
    expiresAt: new Date(Date.now() + 10 * DAY),
    ...fields,
  }).returning());
  return row!;
}

describe('runPatchAdvisoryFeedSync end to end (#14137)', () => {
  it('verifies a signed feed, creates active feed rows, advances the cursor, and the resolver enforces them', async () => {
    const key = generateTestKeyPair();
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', key.publicKeyBase64);
    const entries = [
      entry({ seq: 1, packageId: 'zoom.zoom', version: '6.4.1' }),
      entry({ seq: 2, packageId: 'Mozilla.Firefox', version: '128.0.1', severity: 'fails_to_install', failureClass: 'installer_failed' }),
      entry({ seq: 3, packageId: 'Not.Indexed', version: '1.0' }),
    ];
    const feed = buildTestFeed({ key, entries, pageSize: 2 });

    __setLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
    const requested: string[] = [];
    const serve = ((options: any, callback?: any) => {
      const path = String(options.path);
      requested.push(`${options.host}${path}`);
      const file = path.replace('/patch-advisories/', '');
      const body = file === 'manifest.json' ? feed.manifest
        : file === 'manifest.json.ed25519' ? feed.signature
          : feed.pages.get(file);
      const req = new EventEmitter() as any;
      req.write = vi.fn();
      req.destroy = vi.fn();
      req.setTimeout = vi.fn();
      req.end = vi.fn(() => {
        const res = new EventEmitter() as any;
        res.statusCode = body ? 200 : 404;
        res.statusMessage = '';
        res.headers = {};
        res.setEncoding = vi.fn();
        res.pause = vi.fn();
        res.resume = vi.fn();
        res.destroy = vi.fn();
        res.complete = true;
        callback?.(res);
        if (body) res.emit('data', body);
        res.emit('end');
      });
      return req;
    }) as any;
    vi.spyOn(https, 'request').mockImplementation(serve);
    vi.spyOn(http, 'request').mockImplementation(serve);

    const result = await runPatchAdvisoryFeedSync();
    expect(result).toMatchObject({
      status: 'applied',
      lastSeq: 3,
      result: { applied: 2, skippedUnknownPackage: 1 },
    });
    expect(requested.every((r) => r.startsWith(FEED_HOST))).toBe(true);

    const stored = await rows();
    expect(stored.map((r) => [r.packageId, r.version, r.origin, r.state, r.severity])).toEqual([
      ['Mozilla.Firefox', '128.0.1', 'feed', 'active', 'fails_to_install'],
      ['Zoom.Zoom', '6.4.1', 'feed', 'active', 'removes_app'],
    ]);
    expect(stored.every((r) => r.activatedAt !== null && r.feedRevision === 1 && /^[0-9a-f]{64}$/.test(r.contentHash ?? ''))).toBe(true);

    const cursor = await cursorRow();
    expect(cursor).toMatchObject({ namespace: 'patch-advisories', lastSeq: 3, lastError: null });
    expect(cursor!.lastManifestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cursor!.lastAppliedAt).not.toBeNull();

    // Enforced like an automatic hold.
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const held = await withSystemDbAccessContext(() => db.execute<{ version: string; origin: string }>(sql`
      SELECT version, origin FROM public.breeze_patch_held_versions(${org.id}::uuid, 'winget', ARRAY['zoom.zoom']::text[], true)
    `));
    expect([...held].map((r) => `${r.version}:${r.origin}`)).toEqual(['6.4.1:advisory']);

    // The same manifest again: up to date, no page fetched.
    requested.length = 0;
    expect(await runPatchAdvisoryFeedSync()).toEqual({ status: 'up_to_date' });
    expect(requested.some((r) => r.includes('entries-'))).toBe(false);
  });

  it('not_configured touches nothing', async () => {
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', '');
    const fetchFeed = vi.fn();
    expect(await runPatchAdvisoryFeedSync({ fetchFeed })).toEqual({ status: 'not_configured' });
    expect(fetchFeed).not.toHaveBeenCalled();
    expect(await cursorRow()).toBeUndefined();
  });
});

describe('applying feed entries (#14137)', () => {
  it('re-applying the same entries is idempotent', async () => {
    const e = entry({ seq: 1 });
    expect(await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([e], 1) })).toMatchObject({ status: 'applied' });
    const before = await rows();
    const again = await withSystemDbAccessContext(() => applyFeedEntries([e]));
    expect(again).toMatchObject({ applied: 0, skippedStale: 1 });
    const after = await rows();
    expect(after).toEqual(before);
  });

  it('skips an unknown package and an expired entry; the cursor still advances', async () => {
    const result = await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([
        entry({ seq: 1, packageId: 'Unknown.Package' }),
        entry({ seq: 2, expiresAt: new Date(Date.now() - 1000).toISOString() }),
      ], 2),
    });
    expect(result).toMatchObject({ status: 'applied', lastSeq: 2, result: { applied: 0, skippedUnknownPackage: 1, skippedExpired: 1 } });
    expect(await rows()).toHaveLength(0);
    expect(await cursorRow()).toMatchObject({ lastSeq: 2, lastManifestHash: HASH });
  });

  it('a rejected fetch changes no row, keeps the cursor and alerts once across two runs', async () => {
    await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1 })], 1) });
    const before = await rows();
    const sendAlert = vi.fn(async () => true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reject = async (): Promise<SignedFeedResult<FeedEntry>> => ({ status: 'rejected', reason: 'bad_signature', detail: 'no key verifies' });

    expect(await runPatchAdvisoryFeedSync({ fetchFeed: reject, sendAlert })).toMatchObject({ status: 'rejected', alerted: true });
    expect(await runPatchAdvisoryFeedSync({ fetchFeed: reject, sendAlert })).toMatchObject({ status: 'rejected', alerted: false });
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual(before);
    expect(await cursorRow()).toMatchObject({ lastSeq: 1, lastManifestHash: HASH, lastError: 'bad_signature: no key verifies' });

    // A different error alerts again.
    await runPatchAdvisoryFeedSync({
      fetchFeed: async () => ({ status: 'rejected', reason: 'seq_gap', detail: 'expected 2, found 4' }),
      sendAlert,
    });
    expect(sendAlert).toHaveBeenCalledTimes(2);

    // A good check clears the error, so the same failure later alerts again.
    await runPatchAdvisoryFeedSync({ fetchFeed: async () => ({ status: 'up_to_date' }) });
    expect(await cursorRow()).toMatchObject({ lastError: null, lastErrorAt: null });
  });

  it('promotes a local candidate and keeps an instance row\'s live removes_app and later expiry', async () => {
    const candidate = await insertAdvisory({ state: 'candidate', severity: 'fails_to_install' });
    const laterExpiry = new Date(Date.now() + 40 * DAY);
    await insertAdvisory({
      packageId: 'Mozilla.Firefox', version: '128.0.1', state: 'active', severity: 'removes_app', failureClass: null,
      activatedAt: new Date(Date.now() - DAY), expiresAt: laterExpiry,
    });
    await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([
        entry({ seq: 1, severity: 'removes_app' }),
        entry({ seq: 2, packageId: 'Mozilla.Firefox', version: '128.0.1', severity: 'fails_to_install', failureClass: 'installer_failed' }),
      ], 2),
    });
    const [firefox, zoom] = await rows();
    expect(zoom).toMatchObject({ id: candidate.id, origin: 'instance', state: 'active', severity: 'removes_app' });
    expect(zoom!.activatedAt).not.toBeNull();
    expect(firefox).toMatchObject({ origin: 'instance', state: 'active', severity: 'removes_app', failureClass: null });
    expect(firefox!.expiresAt.getTime()).toBe(laterExpiry.getTime());
  });

  it('a feed withdrawal never withdraws an instance row; it only clears the feed fields', async () => {
    await insertAdvisory({ state: 'active', activatedAt: new Date() });
    const id = '1'.repeat(32);
    await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1, id })], 1) });
    expect((await rows())[0]).toMatchObject({ origin: 'instance', state: 'active', feedId: id, feedRevision: 1 });

    await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([entry({ seq: 2, id, revision: 2, state: 'withdrawn' })], 2, 'b'.repeat(64)),
    });
    expect((await rows())[0]).toMatchObject({ origin: 'instance', state: 'active', feedId: null, feedRevision: null, contentHash: null });
  });

  it('a feed withdrawal withdraws a feed row, and a higher revision brings it back', async () => {
    const id = '2'.repeat(32);
    await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1, id })], 1) });
    await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([entry({ seq: 2, id, revision: 2, state: 'withdrawn' })], 2, 'b'.repeat(64)),
    });
    expect((await rows())[0]).toMatchObject({
      origin: 'feed', state: 'withdrawn', withdrawalReason: FEED_WITHDRAWAL_REASON, reviewedBy: null, feedRevision: 2,
    });

    await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([entry({ seq: 3, id, revision: 3 })], 3, 'c'.repeat(64)),
    });
    expect((await rows())[0]).toMatchObject({ origin: 'feed', state: 'active', feedRevision: 3 });
  });

  it('a withdrawal for a version with no row creates nothing', async () => {
    const result = await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1, state: 'withdrawn' })], 1) });
    expect(result).toMatchObject({ result: { skippedNoRow: 1 } });
    expect(await rows()).toHaveLength(0);
  });

  it('a row a platform admin withdrew stays withdrawn when the feed says active', async () => {
    const partner = await createPartner();
    const admin = await createUser({ partnerId: partner.id });
    await insertAdvisory({
      origin: 'feed', state: 'withdrawn', withdrawnAt: new Date(), withdrawalReason: 'False positive on our fleet',
      reviewedBy: admin.id, feedId: '3'.repeat(32), feedRevision: 1,
    });
    const result = await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([entry({ seq: 1, id: '3'.repeat(32), revision: 2 })], 1),
    });
    expect(result).toMatchObject({ result: { keptWithdrawn: 1, applied: 0 } });
    expect((await rows())[0]).toMatchObject({ state: 'withdrawn', withdrawalReason: 'False positive on our fleet', feedRevision: 2 });
  });

  it('feed_revision only moves up', async () => {
    const id = '4'.repeat(32);
    await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([entry({ seq: 1, id, revision: 2, severity: 'removes_app' })], 1),
    });
    const result = await withSystemDbAccessContext(() => applyFeedEntries([
      entry({ id, revision: 1, severity: 'fails_to_install', failureClass: 'installer_failed' }),
    ]));
    expect(result).toMatchObject({ skippedStale: 1, applied: 0 });
    expect((await rows())[0]).toMatchObject({ feedRevision: 2, severity: 'removes_app' });
  });

  it('applies nothing when another run moved the cursor while this one was fetching', async () => {
    const result = await runPatchAdvisoryFeedSync({
      fetchFeed: async () => {
        await withSystemDbAccessContext(() => db.insert(signedFeedCursors)
          .values({ namespace: 'patch-advisories', lastSeq: 5, lastManifestHash: 'd'.repeat(64) }));
        return applied([entry({ seq: 1 })], 1);
      },
    });
    expect(result).toEqual({ status: 'up_to_date' });
    expect(await rows()).toHaveLength(0);
    expect(await cursorRow()).toMatchObject({ lastSeq: 5 });
  });

  it('retries an alert that was not delivered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reject = async (): Promise<SignedFeedResult<FeedEntry>> => ({ status: 'rejected', reason: 'fetch_failed', detail: 'HTTP 503' });
    const failing = vi.fn(async () => false);
    expect(await runPatchAdvisoryFeedSync({ fetchFeed: reject, sendAlert: failing })).toMatchObject({ alerted: false });
    const throwing = vi.fn(async () => { throw new Error('webhook down'); });
    expect(await runPatchAdvisoryFeedSync({ fetchFeed: reject, sendAlert: throwing })).toMatchObject({ alerted: false });
    const working = vi.fn(async () => true);
    expect(await runPatchAdvisoryFeedSync({ fetchFeed: reject, sendAlert: working })).toMatchObject({ alerted: true });
    expect(await runPatchAdvisoryFeedSync({ fetchFeed: reject, sendAlert: working })).toMatchObject({ alerted: false });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(working).toHaveBeenCalledTimes(1);
    expect(await cursorRow()).toMatchObject({ lastError: 'fetch_failed: HTTP 503', lastAlertedError: 'fetch_failed: HTTP 503' });
  });

  it('a database failure partway through a batch rolls back every entry and the cursor, and is recorded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendAlert = vi.fn(async () => true);
    // The second entry bypasses the schema (as a bug would) and fails the table's CHECK.
    const bad = { ...entry({ seq: 2, packageId: 'Mozilla.Firefox' }), version: 'bad version' } as FeedEntry;
    await expect(runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([entry({ seq: 1 }), bad], 2),
      sendAlert,
    })).rejects.toThrow();
    expect(await rows()).toHaveLength(0);
    const cursor = await cursorRow();
    expect(cursor).toMatchObject({ lastSeq: 0, lastManifestHash: null });
    expect(cursor!.lastError).toMatch(/^apply_failed: /);
    expect(sendAlert).toHaveBeenCalledTimes(1);
  });

  it('does not promote a candidate the aggregator brought back after a platform admin withdrew it', async () => {
    await insertAdvisory({
      state: 'candidate', withdrawnAt: new Date(Date.now() - DAY), withdrawalReason: 'Not our problem', reviewedBy: null,
    });
    const result = await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1 })], 1) });
    expect(result).toMatchObject({ result: { keptWithdrawn: 1, applied: 0 } });
    expect((await rows())[0]).toMatchObject({ state: 'candidate', activatedAt: null });
  });

  it('brings an expired instance row back as active', async () => {
    await insertAdvisory({ state: 'expired', expiresAt: new Date(Date.now() - DAY) });
    await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1, severity: 'fails_to_install', failureClass: 'installer_failed' })], 1) });
    const [row] = await rows();
    expect(row).toMatchObject({ origin: 'instance', state: 'active' });
    expect(row!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 19 * DAY);
  });

  it('a feed withdrawal keeps the reason and reviewer of a feed row a platform admin withdrew', async () => {
    const partner = await createPartner();
    const admin = await createUser({ partnerId: partner.id });
    const id = '5'.repeat(32);
    await insertAdvisory({
      origin: 'feed', state: 'withdrawn', withdrawnAt: new Date(), withdrawalReason: 'Checked by hand', reviewedBy: admin.id,
      feedId: id, feedRevision: 1,
    });
    await runPatchAdvisoryFeedSync({ fetchFeed: async () => applied([entry({ seq: 1, id, revision: 2, state: 'withdrawn' })], 1) });
    expect((await rows())[0]).toMatchObject({ state: 'withdrawn', withdrawalReason: 'Checked by hand', reviewedBy: admin.id, feedRevision: 2 });
  });

  it('one batch holding two revisions of the same entry, out of order, ends at the higher one', async () => {
    const id = '6'.repeat(32);
    const result = await runPatchAdvisoryFeedSync({
      fetchFeed: async () => applied([
        entry({ seq: 2, id, revision: 2, state: 'withdrawn' }),
        entry({ seq: 1, id, revision: 1 }),
      ], 2),
    });
    expect(result).toMatchObject({ result: { applied: 2 } });
    expect((await rows())[0]).toMatchObject({ origin: 'feed', state: 'withdrawn', feedRevision: 2 });
  });
});
