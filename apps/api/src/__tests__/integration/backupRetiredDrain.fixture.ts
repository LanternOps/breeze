import './setup';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, vi } from 'vitest';
import { drainRetiredBackupObjects } from '../../jobs/backupRetiredDrain';
import { sql } from 'drizzle-orm';
import * as rootedStorage from '../../services/backupRootedStorage';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSnapshotRetirements, backupSnapshots, devices, organizations, partners, sites,
} from '../../db/schema';
import {
  normalizeStorageIdentity,
} from '../../jobs/backupRetention';

const OLD = new Date(Date.now() - 20 * 86_400_000);

let stored: Map<string, string>;
export const hooks: { afterDelete?: () => Promise<void>; beforeFolder?: () => Promise<void> } = {};
let batches: string[][];
export function resetStored(map: Map<string, string>) { stored = map; }

/** One in-memory bucket. Only the explicitly young folder is recent. */
function fakeStorage() {
  vi.spyOn(rootedStorage, 'iterateRootedObjects').mockImplementation(async function* (_storage: unknown, prefix: string) {
    if (prefix !== 'snapshots') await hooks.beforeFolder?.();
    const items = [...stored.keys()].filter(key => key.startsWith(`${prefix}/`)).sort()
      .map(key => ({ key, lastModified: key.startsWith('snapshots/young/') ? new Date() : OLD }));
    if (items.length > 0) yield items;
  } as never);
  vi.spyOn(rootedStorage, 'deleteRootedObjectKeys').mockImplementation((async (_storage: unknown, keys: string[]) => {
    batches.push(keys);
    for (const key of keys) stored.delete(key);
    const action = hooks.afterDelete;
    hooks.afterDelete = undefined;
    await action?.();
    return { deletedKeys: keys, failedKeys: [] };
  }) as never);
  const read = (key: string) => {
    const body = stored.get(key);
    if (body === undefined) throw Object.assign(new Error('not found'), { name: 'NoSuchKey' });
    return body;
  };
  vi.spyOn(rootedStorage, 'openRootedObjectStream').mockImplementation((async (_s: unknown, key: string) => Readable.from([Buffer.from(read(key))])) as never);
  vi.spyOn(rootedStorage, 'fetchRootedObjectText').mockImplementation((async (_s: unknown, key: string) => read(key)) as never);
}

function putSnapshot(id: string, backupPaths: string[], opts: { manifest?: boolean } = {}) {
  for (const path of backupPaths) if (path.startsWith(`snapshots/${id}/`)) stored.set(path, 'x');
  if (opts.manifest !== false) {
    stored.set(`snapshots/${id}/manifest.json`, JSON.stringify({ id, files: backupPaths.map((backupPath) => ({ sourcePath: `/${backupPath}`, backupPath })) }));
  }
}

async function seed(provider: 's3' | 'local' = 's3') {
  return withSystemDbAccessContext(async () => {
    const u = randomUUID();
    const [partner] = await db.insert(partners).values({ name: u, slug: u, type: 'msp', plan: 'pro', status: 'active' }).returning({ id: partners.id });
    const org = async (name: string) => {
      const [row] = await db.insert(organizations).values({
        currencyCode: 'USD', partnerId: partner!.id, name, slug: `${name}-${u}`, type: 'customer', status: 'active',
      }).returning({ id: organizations.id });
      const [site] = await db.insert(sites).values({ orgId: row!.id, name }).returning({ id: sites.id });
      return { orgId: row!.id, siteId: site!.id };
    };
    const from = await org('from');
    const to = await org('to');
    const [device] = await db.insert(devices).values({
      orgId: from.orgId, siteId: from.siteId, agentId: u, hostname: u, osType: 'linux', osVersion: '1', architecture: 'x86_64',
      agentVersion: '0.0.0-test', backupVersion: '0.133.0', status: 'online',
    }).returning({ id: devices.id });
    const providerConfig = provider === 'local' ? { path: '/tmp/backup-' + u } : { bucket: `bucket-${u}`, region: 'test' };
    const [config] = await db.insert(backupConfigs).values({
      orgId: from.orgId, name: u, type: 'file', provider, providerConfig,
    }).returning({ id: backupConfigs.id });
    return { u, from, to, deviceId: device!.id, configId: config!.id, identity: normalizeStorageIdentity(provider, providerConfig)! };
  });
}
type Seeded = Awaited<ReturnType<typeof seed>>;

type LiveExtra = Partial<typeof backupSnapshots.$inferInsert>;
/** Attested, as every snapshot written since server-issued storage sessions; `extra` overrides. */
const insertLive = (t: Seeded, snapshotId: string, extra: LiveExtra = {}) => withSystemDbAccessContext(async () => {
  const [job] = await db.insert(backupJobs).values({
    orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, status: 'completed', snapshotId, storageIdentity: t.identity,
  }).returning({ id: backupJobs.id });
  await db.insert(backupSnapshots).values({
    orgId: t.from.orgId, jobId: job!.id, deviceId: t.deviceId, configId: t.configId, snapshotId, storageIdentity: t.identity, backupType: 'file', timestamp: OLD,
    integrityStatus: 'attested', ...extra,
  });
});

const insertRetired = (t: Seeded, snapshotId: string) => withSystemDbAccessContext(() => db.insert(backupSnapshotRetirements).values({
  orgId: t.from.orgId, configId: t.configId, deviceId: t.deviceId, snapshotId, storageIdentity: t.identity, backupType: 'file', reason: 'expired',
}));

const move = (t: { deviceId: string }, dest: { orgId: string; siteId: string }) => withSystemDbAccessContext(() => db.execute(sql`
  UPDATE devices SET org_id = ${dest.orgId}::uuid, site_id = ${dest.siteId}::uuid WHERE id = ${t.deviceId}::uuid`));

const run = (mode: 'on' | 'report' = 'on', deadlineMs = Date.now() + 60_000, cursor: string | null = null) =>
  drainRetiredBackupObjects({ mode, cursor, deadlineMs, hardDeadlineMs: deadlineMs + 30_000, saveCursor });

let nextCursor: string | null;
async function saveCursor(value: string | null) { nextCursor = value; }

async function fixture(count = 1, provider: 's3' | 'local' = 's3') {
  stored = new Map();
  batches = [];
  fakeStorage();
  const t = await seed(provider);
  const id = 'old-' + t.u;
  const live = 'new-' + t.u;
  const prefix = 'snapshots/' + id + '/';
  const used = prefix + 'files/shared';
  const manifest = prefix + 'manifest.json';
  const unused = Array.from({ length: count }, (_, i) => prefix + 'files/' + String(i).padStart(6, '0'));
  putSnapshot(id, [used, ...unused]);
  putSnapshot(live, [used]);
  await insertRetired(t, id);
  await insertLive(t, live);
  return { t, id, live, used, manifest, unused };
}

afterEach(() => {
  hooks.afterDelete = hooks.beforeFolder = undefined;
  nextCursor = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

export { OLD, stored, batches, nextCursor, fakeStorage, putSnapshot, seed, insertLive, insertRetired, move, run, fixture };
export type { Seeded };
