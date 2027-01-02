/**
 * GET /backup/snapshots on real Postgres: what the list answers from the stored
 * manifests, and that it does not load the system state's file list to do so.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getTestDb } from './setup';
import { createDevice, setupTestEnvironment } from './db-utils';
import { backupConfigs, backupJobs, backupSnapshots } from '../../db/schema';
import { backupRoutes } from '../../routes/backup';
import { backedUpSystems } from '../../services/vmRestoreEligibility';

// The real function, recorded: it is handed the rows the list query returned.
vi.mock('../../services/vmRestoreEligibility', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/vmRestoreEligibility')>();
  return { ...actual, backedUpSystems: vi.fn(actual.backedUpSystems) };
});

const app = new Hono().route('/api/v1/backup', backupRoutes);

type Manifests = Pick<typeof backupSnapshots.$inferInsert, 'systemStateManifest' | 'layoutManifest'>;

/** Lists one Windows device's snapshots, one per entry, in the given order. */
async function listSnapshots(manifests: Manifests[]) {
  const env = await setupTestEnvironment({
    scope: 'organization',
    rolePermissions: [{ resource: 'organizations', action: 'read' }, { resource: 'backup', action: 'read' }],
  });
  const orgId = env.organization.id;
  const device = await createDevice({ orgId, siteId: env.site.id });
  const [config] = await getTestDb().insert(backupConfigs)
    .values({ orgId, name: 'List', type: 'file', provider: 'local', providerConfig: {} })
    .returning({ id: backupConfigs.id });
  for (const [i, manifest] of manifests.entries()) {
    const [job] = await getTestDb().insert(backupJobs)
      .values({ orgId, configId: config!.id, deviceId: device.id, status: 'completed', type: 'manual' })
      .returning({ id: backupJobs.id });
    await getTestDb().insert(backupSnapshots).values({
      orgId, jobId: job!.id, deviceId: device.id, configId: config!.id, backupType: 'system_image',
      snapshotId: `snap-${i}-${randomUUID()}`, timestamp: new Date(Date.now() + 3_600_000 - i * 1000), ...manifest,
    });
  }

  const res = await app.request(`/api/v1/backup/snapshots?deviceId=${device.id}`, { headers: { Authorization: `Bearer ${env.token}` } });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as {
    data: Array<{ deviceOs: string | null; layoutManifestKey: string | null; layoutPlatform: string | null }>;
  }).data;
}

describe('GET /backup/snapshots', () => {
  beforeEach(() => { vi.mocked(backedUpSystems).mockClear(); });

  it('names the recorded system, else the system of the device, and the disk layout', async () => {
    const layoutManifest = { platform: 'linux', disks: [] };
    const data = await listSnapshots([
      { systemStateManifest: { platform: 'linux', artifacts: [] }, layoutManifest },
      { systemStateManifest: null, layoutManifest: null },
      { systemStateManifest: { artifacts: [] }, layoutManifest: { disks: [] } },
      { systemStateManifest: { platform: 5 }, layoutManifest: { platform: 5 } },
    ]);

    const key = expect.stringMatching(/layout/);
    expect(data.map(({ deviceOs, layoutManifestKey, layoutPlatform }) => ({ deviceOs, layoutManifestKey, layoutPlatform }))).toEqual([
      { deviceOs: 'linux', layoutManifestKey: key, layoutPlatform: 'linux' },
      { deviceOs: 'windows', layoutManifestKey: null, layoutPlatform: null },
      { deviceOs: 'windows', layoutManifestKey: key, layoutPlatform: null },
      { deviceOs: 'windows', layoutManifestKey: key, layoutPlatform: null },
    ]);
  });

  it('does not fetch the files of the system state', async () => {
    await listSnapshots([{ systemStateManifest: { platform: 'linux', artifacts: [{ path: 'etc/fetched.conf' }] } }]);

    const [rows] = vi.mocked(backedUpSystems).mock.calls[0]!;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('etc/fetched.conf');
  });
});
