// Recovery media that a person asked for is built once and always ends: a lost
// job is offered again, a build whose worker died is taken over, and what
// waited too long or was refused says so instead of staying "pending".
import './setup';

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const effects = vi.hoisted(() => ({ offer: vi.fn(async (_id: string) => undefined), authorize: vi.fn(async () => undefined) }));
vi.mock('../../jobs/recoveryMediaWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/recoveryMediaWorker')>()),
  enqueueRecoveryMediaBuild: effects.offer,
}));
vi.mock('../../services/recoveryAuthorizationSubject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/recoveryAuthorizationSubject')>()),
  authorizeQueuedRecoveryWork: effects.authorize,
}));

const store = vi.hoisted(() => ({ objects: new Map<string, Buffer>(), beforeRemove: vi.fn(async (_key: string) => undefined), beforeWrite: vi.fn(async (_key: string) => undefined) }));
vi.mock('../../services/apiLocalBackupStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/apiLocalBackupStorage')>()),
  writeApiLocalBackupObject: async (key: string, _orgId: string, _configId: string, path: string) => {
    const bytes = await readFile(path);
    await store.beforeWrite(key);
    store.objects.set(key, bytes);
  },
  removeApiLocalBackupObject: async (key: string) => { await store.beforeRemove(key); store.objects.delete(key); },
  streamApiLocalBackupObject: async (key: string) => {
    const bytes = store.objects.get(key);
    if (!bytes) throw new Error(`no object at ${key}`);
    return { stream: Readable.from(bytes), size: bytes.length };
  },
}));
vi.mock('../../services/binaryManifest', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/binaryManifest')>()),
  verifyBinaryChecksum: async (input: Record<string, unknown>) => ({ ...input, sha256: 'test', manifestVersion: 'test' }),
}));

import { withSystemDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSnapshots, devices, recoveryMediaArtifacts, recoveryTokens } from '../../db/schema';
import { offersSettledForTests } from '../../jobs/offerEach';
import { runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import {
  authorizeAndClaimRecoveryMediaArtifact, buildRecoveryMediaArtifact, finishRecoveryMediaBuild, getRecoveryMediaDownloadTarget, recordRecoveryMediaBuildFailure,
} from '../../services/recoveryMediaService';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const reaperPass = async () => {
  await runStaleCommandReaperCycle();
  await offersSettledForTests();
};

describe('recovery media that a person asked for', () => {
  let base: { orgId: string; tokenId: string; snapshotId: string };

  beforeEach(async () => {
    effects.offer.mockClear();
    effects.authorize.mockReset().mockResolvedValue(undefined);
    if (!process.env.DATABASE_URL) return;
    const testDb = getTestDb();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [device] = await testDb.insert(devices).values({
      orgId: org.id, siteId: site.id, agentId: `media-${randomUUID().slice(0, 8)}`, hostname: 'media', osType: 'windows',
      osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online',
    }).returning({ id: devices.id });
    const [config] = await testDb.insert(backupConfigs).values({
      orgId: org.id, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/media' },
    }).returning({ id: backupConfigs.id });
    const [job] = await testDb.insert(backupJobs).values({
      orgId: org.id, configId: config!.id, deviceId: device!.id, status: 'completed', snapshotId: `provider-${randomUUID()}`,
    }).returning({ id: backupJobs.id, snapshotId: backupJobs.snapshotId });
    const [snapshot] = await testDb.insert(backupSnapshots).values({
      orgId: org.id, jobId: job!.id, deviceId: device!.id, configId: config!.id, snapshotId: job!.snapshotId!,
    }).returning({ id: backupSnapshots.id });
    const [token] = await testDb.insert(recoveryTokens).values({
      orgId: org.id, deviceId: device!.id, snapshotId: snapshot!.id, tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
      restoreType: 'full', status: 'active', expiresAt: new Date(Date.now() + 60 * MINUTE),
    }).returning({ id: recoveryTokens.id });
    base = { orgId: org.id, tokenId: token!.id, snapshotId: snapshot!.id };
  });

  type Row = typeof recoveryMediaArtifacts.$inferInsert;
  async function seed(row: Partial<Row>): Promise<string> {
    const [created] = await getTestDb().insert(recoveryMediaArtifacts).values({
      ...base, platform: 'windows', architecture: 'x86_64', authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(),
      authorizationGrantRevision: 'grant', authorizationState: 'pending', ...row,
    }).returning({ id: recoveryMediaArtifacts.id });
    return created!.id;
  }
  const read = async (id: string) => (await getTestDb().select().from(recoveryMediaArtifacts).where(eq(recoveryMediaArtifacts.id, id)))[0]!;
  const claim = (id: string) => withSystemDbAccessContext(() => authorizeAndClaimRecoveryMediaArtifact(id));

  dbCase('is offered again when its job was lost', async () => {
    const id = await seed({ createdAt: ago(3 * MINUTE) });
    await reaperPass();
    expect(effects.offer).toHaveBeenCalledWith(id);
    expect(await read(id)).toMatchObject({ status: 'pending' });
  });

  dbCase('is taken over after 15 minutes when its worker died, and not before', async () => {
    const building = { status: 'building', authorizationState: 'authorized' as const, createdAt: ago(2 * 60 * MINUTE) };
    const young = await seed({ ...building, authorizationCheckedAt: ago(10 * MINUTE) });
    expect(await claim(young)).toBeNull();
    await reaperPass();
    expect(effects.offer).not.toHaveBeenCalled();

    const old = await seed({ ...building, architecture: 'arm64', authorizationCheckedAt: ago(16 * MINUTE) });
    await reaperPass();
    expect(effects.offer.mock.calls).toEqual([[old]]);
    expect(await claim(old)).toBeInstanceOf(Date);
    expect(await claim(old)).toBeNull();
  });

  dbCase('counts the age of a request from the last time a person asked', async () => {
    const id = await seed({ createdAt: ago(9 * 24 * 60 * MINUTE), metadata: { restartedAt: ago(3 * MINUTE).toISOString() } });
    await reaperPass();
    expect(effects.offer).toHaveBeenCalledWith(id);
    expect(await read(id)).toMatchObject({ status: 'pending' });
  });

  dbCase('two workers that take the same request build once', async () => {
    const id = await seed({});
    const claims = await Promise.all([claim(id), claim(id), claim(id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  dbCase('the worker that lost its claim writes no outcome', async () => {
    const id = await seed({ status: 'building', authorizationState: 'authorized', authorizationCheckedAt: ago(16 * MINUTE) });
    const first = (await read(id)).authorizationCheckedAt!;
    const second = await claim(id);
    await withSystemDbAccessContext(() => recordRecoveryMediaBuildFailure(id, new Error('late'), first));
    expect(await withSystemDbAccessContext(() => finishRecoveryMediaBuild(id, first, { status: 'ready' }))).toBe(false);
    expect(await read(id)).toMatchObject({ status: 'building' });
    expect(await withSystemDbAccessContext(() => finishRecoveryMediaBuild(id, second!, { status: 'ready' }))).toBe(true);
    expect(await read(id)).toMatchObject({ status: 'ready' });
  });

  dbCase.each([
    ['a request that waited a day', { createdAt: ago(25 * 60 * MINUTE) }, /was not built within 24 hours/],
    ['a build that stood still for a day', {
      status: 'building', authorizationState: 'authorized' as const, createdAt: ago(26 * 60 * MINUTE), authorizationCheckedAt: ago(25 * 60 * MINUTE),
    }, /was not built within 24 hours/],
    ['a build whose takeover was refused', {
      status: 'building', createdAt: ago(20 * MINUTE), authorizationState: 'denied' as const, authorizationDenialCode: 'base_permission_denied',
      authorizationCheckedAt: ago(2 * MINUTE),
    }, /may no longer/],
    ['a request that was refused', {
      createdAt: ago(3 * MINUTE), authorizationState: 'denied' as const, authorizationDenialCode: 'base_permission_denied', authorizationCheckedAt: ago(2 * MINUTE),
    }, /may no longer/],
  ])('%s ends as failed, with the reason', async (_name, row, reason) => {
    const id = await seed(row);
    await reaperPass();
    expect(effects.offer).not.toHaveBeenCalled();
    const after = await read(id);
    expect(after.status).toBe('failed');
    expect((after.metadata as { error: string }).error).toMatch(reason);
  });

  dbCase.each([
    ['failed', {}],
    ['pending', {}],
    ['building', { authorizationState: 'authorized' as const, authorizationCheckedAt: ago(16 * MINUTE) }],
  ])('a request that is %s is not built any more after 24 hours, unless a person asked again', async (status, row) => {
    const createdAt = ago(25 * 60 * MINUTE);
    const late = await seed({ status, createdAt, ...row });
    expect(await claim(late)).toBeNull();
    expect(await read(late)).toMatchObject({ status });

    const again = await seed({ status, createdAt, architecture: 'arm64', metadata: { restartedAt: ago(MINUTE).toISOString() }, ...row });
    expect(await claim(again)).toBeInstanceOf(Date);
  });

  dbCase('a request that turns a day old during the authorization, and is ended then, is not built', async () => {
    const id = await seed({ createdAt: ago(24 * 60 * MINUTE - 2_000) });
    effects.authorize.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      await reaperPass();
    });
    expect(await claim(id)).toBeNull();
    expect(await read(id)).toMatchObject({ status: 'failed', metadata: { error: expect.stringMatching(/was not built within 24 hours/) } });
  });

  describe('its files', () => {
    let binaries: string;
    beforeEach(async () => {
      store.objects.clear();
      store.beforeWrite.mockReset().mockResolvedValue(undefined);
      store.beforeRemove.mockReset().mockResolvedValue(undefined);
      binaries = await mkdtemp(join(tmpdir(), 'media-test-'));
      await writeFile(join(binaries, 'breeze-backup-windows-amd64.exe'), 'helper');
      vi.stubEnv('BINARY_SOURCE', 'local');
      vi.stubEnv('BACKUP_BINARY_DIR', binaries);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(binaries, { recursive: true, force: true });
    });
    const build = (id: string, claimedAt: Date) =>
      withSystemDbAccessContext(() => buildRecoveryMediaArtifact(id, claimedAt, 'https://breeze.example'));
    const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    async function downloaded(id: string): Promise<Buffer> {
      const target = await withSystemDbAccessContext(() => getRecoveryMediaDownloadTarget(base.orgId, id));
      const chunks: Buffer[] = [];
      for await (const chunk of (target as { stream: Readable }).stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    }

    dbCase('of the first build lie where v0.134.0 looks for them', async () => {
      const id = await seed({ architecture: 'amd64' });
      await build(id, (await claim(id))!);
      const row = await read(id);
      expect(row).toMatchObject({ status: 'legacy_unsigned', storageKey: expect.stringMatching(new RegExp(`^recovery-media/${id}/[^/]+$`)) });
      expect(sha256(await downloaded(id))).toBe(row.checksumSha256);
    });

    dbCase('are those of the build that ended, although the one before it still writes', async () => {
      const id = await seed({ architecture: 'amd64' });
      let release!: () => void;
      let reached!: () => void;
      const uploading = new Promise<void>((resolve) => { reached = resolve; });
      store.beforeWrite.mockImplementationOnce(() => {
        reached();
        return new Promise<undefined>((resolve) => { release = () => resolve(undefined); });
      });
      const first = build(id, (await claim(id))!).catch((error: unknown) => error);
      await uploading;

      // Its worker is given up; the file it writes is still on its way.
      await getTestDb().update(recoveryMediaArtifacts).set({ authorizationCheckedAt: ago(16 * MINUTE) }).where(eq(recoveryMediaArtifacts.id, id));
      await writeFile(join(binaries, 'breeze-backup-windows-amd64.exe'), 'another helper');
      await build(id, (await claim(id))!);
      const row = await read(id);
      release();
      expect(await first).toBeInstanceOf(Error);

      expect(await read(id)).toEqual(row);
      expect(sha256(await downloaded(id))).toBe(row.checksumSha256);
      expect(store.objects.get(row.checksumStorageKey!)!.toString()).toContain(row.checksumSha256!);
      await vi.waitFor(() => expect([...store.objects.keys()].sort()).toEqual([row.checksumStorageKey, row.storageKey].sort()));
    });

    dbCase('of an earlier build are deleted after the outcome is saved, and do not hold up a revocation', async () => {
      const id = await seed({ architecture: 'amd64' });
      await build(id, (await claim(id))!);
      const first = await read(id);
      await getTestDb().update(recoveryMediaArtifacts).set({ status: 'pending' }).where(eq(recoveryMediaArtifacts.id, id));
      const seen: unknown[] = [];
      store.beforeRemove.mockImplementation(async () => {
        seen.push([...await getTestDb().execute(sql`SELECT status FROM recovery_media_artifacts WHERE id = ${id} FOR UPDATE SKIP LOCKED`)]);
      });
      await build(id, (await claim(id))!);
      const second = await read(id);
      await vi.waitFor(() => expect([...store.objects.keys()].sort()).toEqual([second.checksumStorageKey, second.storageKey].sort()));
      expect(second.storageKey).not.toBe(first.storageKey);
      expect(seen).toEqual([[{ status: 'legacy_unsigned' }], [{ status: 'legacy_unsigned' }], [{ status: 'legacy_unsigned' }]]);
    });
  });
});
