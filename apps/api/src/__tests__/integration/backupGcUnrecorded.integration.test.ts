import './setup';

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshotRetirements, backupSnapshots, devices } from '../../db/schema';
import { drainRetiredBackupObjects } from '../../jobs/backupRetiredDrain';
import { normalizeStorageIdentity, sweepUnreferencedBackupObjects } from '../../jobs/backupRetention';
import { __setBackupS3ClientFactoryForTests } from '../../services/backupSnapshotStorage';
import { InMemoryS3 } from '../helpers/inMemoryS3';
import { giveUpReservation } from './backupReservationFixtures';
import { createOrganization, createPartner, createSite } from './db-utils';

/**
 * A finished backup that this database does not know is not garbage: the
 * database may be the one that is behind. The real sweep on real Postgres,
 * over an in-memory S3 behind the real list / get / delete code.
 */
const runDb = it.runIf(!!process.env.DATABASE_URL);
const s3 = new InMemoryS3();
const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS);

beforeAll(() => __setBackupS3ClientFactoryForTests(() => s3.client() as never));
afterAll(() => __setBackupS3ClientFactoryForTests(null));

let warnings: string[];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const s3Config = (bucket: string, endpoint = 'https://old-name.example.test') => ({
  bucket, region: 'us-east-1', endpoint, accessKey: 'test-access-key', secretKey: 'test-secret-key',
});

async function destination(bucket: string) {
  const providerConfig = s3Config(bucket);
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const unique = randomUUID();
    const [device] = await db.insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: unique, hostname: unique, osType: 'linux', osVersion: '1', architecture: 'x86_64',
      agentVersion: '0.0.0-test', backupVersion: '0.112.0', status: 'online',
    }).returning({ id: devices.id });
    const [config] = await db.insert(backupConfigs)
      .values({ orgId: org.id, name: `Destination ${unique}`, type: 'file', provider: 's3', providerConfig })
      .returning({ id: backupConfigs.id });
    return { orgId: org.id, deviceId: device!.id, configId: config!.id, identity: normalizeStorageIdentity('s3', providerConfig) };
  });
}
type Destination = Awaited<ReturnType<typeof destination>>;

const recordLive = (d: Destination, snapshotId: string) => withSystemDbAccessContext(async () => {
  const [job] = await db.insert(backupJobs)
    .values({ orgId: d.orgId, configId: d.configId, deviceId: d.deviceId, status: 'completed', snapshotId }).returning({ id: backupJobs.id });
  await db.insert(backupSnapshots).values({
    orgId: d.orgId, jobId: job!.id, deviceId: d.deviceId, configId: d.configId, snapshotId, storageIdentity: d.identity, backupType: 'file',
  });
});
const recordRetired = (d: Destination, snapshotId: string) => withSystemDbAccessContext(() => db.insert(backupSnapshotRetirements).values({
  orgId: d.orgId, configId: d.configId, deviceId: d.deviceId, snapshotId, storageIdentity: d.identity, backupType: 'file',
  reason: 'expired', retiredAt: ago(20),
}));

/** A finished backup in storage. `uses`: files of other backups its manifest names. Returns its keys. */
function finished(bucket: string, id: string, days: number, uses: string[] = []): string[] {
  const own = `snapshots/${id}/files/own.dat`;
  const root = `snapshots/${id}/manifest.json`;
  s3.put(bucket, own, 'x', ago(days));
  s3.put(bucket, root, JSON.stringify({ formatVersion: 2, files: [own, ...uses].map((backupPath) => ({ backupPath })) }), ago(days));
  return [own, root];
}
const unknownIn = (id: string) => warnings.filter((m) => m.includes('have no record') && m.includes(id));

runDb('a new server on a bucket that already holds backups deletes none of them, however often it runs', async () => {
  const bucket = `unrecorded-new-${randomUUID()}`;
  await destination(bucket);
  const kept = [
    ...finished(bucket, 'year-old', 400),
    ...finished(bucket, 'ten-days', 10, ['snapshots/year-old/files/shared.dat']),
    ...finished(bucket, 'yesterday', 1),
  ];
  // Used by another backup only, and used by none: an unknown folder is kept whole.
  s3.put(bucket, 'snapshots/year-old/files/shared.dat', 'x', ago(400));
  s3.put(bucket, 'snapshots/year-old/files/in-no-manifest.dat', 'x', ago(400));
  kept.push('snapshots/year-old/files/shared.dat', 'snapshots/year-old/files/in-no-manifest.dat');
  // An upload that never finished has no manifest. It still goes.
  s3.put(bucket, 'snapshots/unfinished/files/part.dat', 'x', ago(30));

  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 1, orphansSwept: 0, unrecordedKept: 3, blockedIdentities: 0 });
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 0, unrecordedKept: 3 });
  expect(s3.keys(bucket)).toEqual([...kept].sort());
  expect(unknownIn('year-old')[0]).toContain('3 finished backup(s)');
});

runDb('a database older than its storage keeps the later backups, and what they use of the ones it retires', async () => {
  const bucket = `unrecorded-dump-${randomUUID()}`;
  const d = await destination(bucket);
  await recordLive(d, 'in-the-dump');
  await recordRetired(d, 'retired-base');
  const live = finished(bucket, 'in-the-dump', 40);
  const base = finished(bucket, 'retired-base', 60);
  s3.put(bucket, 'snapshots/retired-base/files/still-used.dat', 'x', ago(60));
  const later = finished(bucket, 'after-the-dump', 20, ['snapshots/retired-base/files/still-used.dat']);

  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: base.length, unrecordedKept: 1, blockedIdentities: 0 });
  expect(s3.keys(bucket)).toEqual([...live, ...later, 'snapshots/retired-base/files/still-used.dat'].sort());
});

runDb('after the address of a destination changes, its backups stay; those it had retired still go', async () => {
  const bucket = `unrecorded-address-${randomUUID()}`;
  const d = await destination(bucket);
  for (const id of ['old-address', 'also-live']) await recordLive(d, id);
  for (const id of ['old-address-retired', 'also-live']) await recordRetired(d, id);
  const kept = [...finished(bucket, 'old-address', 30), ...finished(bucket, 'also-live', 30)];
  finished(bucket, 'old-address-retired', 30);
  await withSystemDbAccessContext(() => db.update(backupConfigs)
    .set({ providerConfig: s3Config(bucket, 'https://new-name.example.test') }).where(eq(backupConfigs.id, d.configId)));

  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 2, orphansSwept: 1, unrecordedKept: 2 });
  expect(s3.keys(bucket)).toEqual(kept.sort());
  expect(unknownIn('old-address')[0]).toContain('2 of them are listed under another address');
});

runDb('a retirement of another destination, of this organization or another, does not decide about a backup found here', async () => {
  const bucket = `unrecorded-other-${randomUUID()}`;
  const here = await destination(bucket);
  const otherConfig = s3Config(`${bucket}-second`);
  const [second] = await withSystemDbAccessContext(() => db.insert(backupConfigs)
    .values({ orgId: here.orgId, name: 'Second', type: 'file', provider: 's3', providerConfig: otherConfig }).returning({ id: backupConfigs.id }));
  await recordRetired({ ...here, configId: second!.id, identity: normalizeStorageIdentity('s3', otherConfig) }, 'copied');
  await recordRetired(await destination(`${bucket}-elsewhere`), 'copied-too');
  await recordLive(here, 'own');
  const kept = [...finished(bucket, 'copied', 30), ...finished(bucket, 'copied-too', 30), ...finished(bucket, 'own', 30)];
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 0, unrecordedKept: 2 });
  expect(s3.keys(bucket)).toEqual(kept.sort());
});

runDb('an unrecorded backup whose manifest cannot be read stops the deletions: what it uses is not known', async () => {
  const bucket = `unrecorded-unreadable-${randomUUID()}`;
  const d = await destination(bucket);
  await recordRetired(d, 'retired');
  finished(bucket, 'retired', 30);
  s3.put(bucket, 'snapshots/damaged/manifest.json', '{', ago(30));
  const before = s3.keys(bucket);
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 0, blockedIdentities: 1, unrecordedKept: 1 });
  expect(s3.keys(bucket)).toEqual(before);
  expect(unknownIn('damaged')).toHaveLength(1);
});

runDb('an older dump that still lists backups gone since then stops the deletions and still names the unknown ones', async () => {
  const bucket = `unrecorded-gone-${randomUUID()}`;
  const d = await destination(bucket);
  await recordLive(d, 'retired-after-the-dump');
  finished(bucket, 'after-the-dump', 20);
  const before = s3.keys(bucket);
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 0, blockedIdentities: 1, unrecordedKept: 1 });
  expect(s3.keys(bucket)).toEqual(before);
  expect(unknownIn('after-the-dump')).toHaveLength(1);
});

runDb('an id this server gave up: reclaimed only when its manifest came through an address this database issued', async () => {
  const bucket = `unrecorded-given-up-${randomUUID()}`;
  const d = await destination(bucket);
  // Its result was lost; it was finished while this server's addresses were valid.
  await giveUpReservation(d, 'result-lost', { issuedUntil: ago(30) });
  finished(bucket, 'result-lost', 30.001);
  // In progress when the dump was taken: finished later, with addresses the dump does not have.
  await giveUpReservation(d, 'in-flight', { issuedUntil: ago(30.1) });
  const kept = finished(bucket, 'in-flight', 30);
  // No address on record at all.
  await giveUpReservation(d, 'no-session', { issuedUntil: null });
  kept.push(...finished(bucket, 'no-session', 30));
  // Only an unfinished upload: goes by its age, as before.
  await giveUpReservation(d, 'unfinished', { issuedUntil: ago(30) });
  s3.put(bucket, 'snapshots/unfinished/files/part.dat', 'x', ago(30));

  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 3, orphansSwept: 1, unrecordedKept: 2 });
  expect(s3.keys(bucket)).toEqual(kept.sort());
});

runDb.each(['sweep', 'drain'] as const)('%s: keeps what unknown, reserved and given-up finished backups use of a retired one', async (lane) => {
  const bucket = `unrecorded-uses-${randomUUID()}`;
  const d = await destination(bucket);
  await recordRetired(d, 'base');
  finished(bucket, 'base', 60);
  const uses = ['unknown', 'reserved', 'in-flight'].map((id) => {
    const key = `snapshots/base/files/for-${id}.dat`;
    s3.put(bucket, key, 'x', ago(60));
    return key;
  });
  await giveUpReservation(d, 'reserved', { state: 'reserved', issuedUntil: ago(20) });
  await giveUpReservation(d, 'in-flight', { issuedUntil: ago(20.1) });
  const kept = [...finished(bucket, 'unknown', 20, [uses[0]!]), ...finished(bucket, 'reserved', 20, [uses[1]!]), ...finished(bucket, 'in-flight', 20, [uses[2]!])];
  if (lane === 'sweep') await sweepUnreferencedBackupObjects();
  else {
    const until = Date.now() + 60_000;
    expect(await drainRetiredBackupObjects({ mode: 'on', deadlineMs: until, hardDeadlineMs: until, cursor: null, saveCursor: async () => {} }))
      .toMatchObject({ objects: 2, partial: false });
  }
  expect(s3.keys(bucket)).toEqual([...kept, ...uses].sort());
});

runDb('while deletions are held back for an old agent, an unknown backup keeps even its unused files', async () => {
  const bucket = `unrecorded-deferred-${randomUUID()}`;
  const d = await destination(bucket);
  await recordLive(d, 'own');
  await withSystemDbAccessContext(async () => {
    await db.update(devices).set({ backupVersion: '0.1.0' }).where(eq(devices.id, d.deviceId));
    await db.update(backupJobs).set({ storageIdentity: d.identity }).where(eq(backupJobs.deviceId, d.deviceId));
  });
  const kept = [...finished(bucket, 'own', 30), ...finished(bucket, 'unknown', 30), 'snapshots/unknown/files/in-no-manifest.dat'];
  for (const id of ['own', 'unknown']) s3.put(bucket, `snapshots/${id}/files/in-no-manifest.dat`, 'x', ago(30));
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 1, deferredIdentities: 1, unrecordedKept: 1 });
  expect(s3.keys(bucket)).toEqual(kept.sort());
});

runDb('organizations that share a bucket report an unrecorded backup once', async () => {
  const bucket = `unrecorded-shared-${randomUUID()}`;
  const [a, b] = [await destination(bucket), await destination(bucket)];
  await recordLive(a, 'of-a');
  await recordLive(b, 'of-b');
  for (const id of ['of-a', 'of-b', 'of-nobody']) finished(bucket, id, 30);
  // Each has retired one under the address its configuration had before: over for one, unknown to the other.
  await recordRetired({ ...a, identity: 's3::earlier::a' }, 'ended-for-a');
  await recordRetired({ ...b, identity: 's3::earlier::b' }, 'ended-for-b');
  for (const id of ['ended-for-a', 'ended-for-b']) finished(bucket, id, 30);
  const reads = () => s3.callsFor(bucket).filter((c) => c.op === 'get' && c.key === 'snapshots/of-nobody/manifest.json').length;
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 4, orphansSwept: 2, unrecordedKept: 1, blockedIdentities: 0 });
  expect(s3.keys(bucket).filter((key) => key.includes('ended-for'))).toEqual([]);
  expect(unknownIn('of-nobody')).toHaveLength(1);
  expect(reads()).toBe(1); // once for both organizations
});

runDb('an unknown backup whose manifest somebody removed goes like an unfinished upload, except for what others use', async () => {
  const bucket = `unrecorded-by-hand-${randomUUID()}`;
  await destination(bucket);
  const [own, root] = finished(bucket, 'not-wanted', 30);
  const used = 'snapshots/not-wanted/files/used-by-later.dat';
  s3.put(bucket, used, 'x', ago(30));
  const later = finished(bucket, 'later', 20, [used]);
  await s3.client().send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: [{ Key: root! }] } }) as never);
  expect(await sweepUnreferencedBackupObjects()).toMatchObject({ deleted: 1, unrecordedKept: 1, blockedIdentities: 0 });
  expect(s3.keys(bucket)).toEqual([...later, used].sort());
  expect(s3.keys(bucket)).not.toContain(own);
});
