/** Local Defender detections (#3695) on real Postgres, as breeze_app under RLS. */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createOrganization, createPartner, createSite } from './db-utils';
import { withDbAccessContext } from '../../db';
import { devices, securityThreats } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { buildIncidentFeed, type IncidentFeedParams } from '../../routes/incidents.helpers';
import { computeAndPersistOrgSecurityPosture, getLatestSecurityPostureForDevice } from '../../services/securityPosture';
import { upsertDefenderDetections, type DefenderDetection } from '../../services/defenderDetections';

const FEED: IncidentFeedParams = { limit: 50, offset: 0, hasDevicesRead: true, allowedDeviceIds: null, allowedSiteIds: null };
type Device = { id: string; orgId: string };

const inOrg = <T>(orgId: string, fn: () => Promise<T>) => withDbAccessContext({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: null, userId: null, currentPartnerId: null,
}, fn);
const submit = (device: Device, ...detections: DefenderDetection[]) =>
  inOrg(device.orgId, () => upsertDefenderDetections(device, detections));
const feed = (orgId: string, params: Partial<IncidentFeedParams> = {}) =>
  inOrg(orgId, () => buildIncidentFeed({ scope: 'organization', orgId } as unknown as AuthContext, { ...FEED, ...params }));
const stored = (device: Device) => getTestDb().select().from(securityThreats).where(eq(securityThreats.deviceId, device.id));

async function newDevice(hostname: string, org?: string): Promise<Device> {
  const orgId = org ?? (await createOrganization({ partnerId: (await createPartner()).id })).id;
  const site = await createSite({ orgId, name: `Site ${hostname}` });
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId: site!.id, agentId: `agent-${hostname}-${Date.now()}`, hostname,
    osType: 'windows', osVersion: '11', architecture: 'x64', agentVersion: '1.0.0',
  }).returning({ id: devices.id });
  return { id: device!.id, orgId };
}

const found: DefenderDetection = {
  detectionId: '{D1}', threatName: 'Trojan:Win32/Test', severityId: 5, statusId: 1,
  initialDetectionTime: '2026-12-20T10:00:00Z', statusChangedTime: '2026-12-20T10:00:00Z',
  resources: ['file:_C:\\Temp\\bad.exe'],
};
const quarantined: DefenderDetection = { ...found, statusId: 3, statusChangedTime: '2026-12-20T10:05:00Z' };

describe.runIf(!!process.env.DATABASE_URL)('Defender detections', () => {
  let a: Device;
  let b: Device;
  beforeEach(async () => {
    a = await newDevice('host-a');
    b = await newDevice('host-b');
  });

  it('keeps one row per detection and follows a later status change only', async () => {
    expect(await submit(a, found)).toBe(1);
    expect(await submit(a, found)).toBe(0);
    expect(await submit(a, quarantined)).toBe(1);
    // An older report that arrives late changes nothing.
    expect(await submit(a, found)).toBe(0);
    const rows = await stored(a);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'quarantined', severity: 'critical', provider: 'windows_defender', filePath: 'C:\\Temp\\bad.exe' });
  });

  it('accepts one detection twice in a report and keeps the later state', async () => {
    expect(await submit(a, quarantined, found)).toBe(1);
    expect((await stored(a))[0]!.status).toBe('quarantined');
  });

  it('does not undo an action taken in Breeze, and keeps its details', async () => {
    await submit(a, found);
    const [row] = await stored(a);
    await getTestDb().update(securityThreats)
      .set({ status: 'quarantined', details: { ...(row!.details as object), quarantinedTo: 'C:\\q\\1' } })
      .where(eq(securityThreats.id, row!.id));
    expect(await submit(a, found)).toBe(0);
    expect((await stored(a))[0]!.status).toBe('quarantined');
    await submit(a, { ...found, statusId: 4, statusChangedTime: '2026-12-21T00:00:00Z' });
    expect((await stored(a))[0]).toMatchObject({
      status: 'quarantined', filePath: 'C:\\Temp\\bad.exe', resolvedAt: null, resolvedBy: null,
      details: { quarantinedTo: 'C:\\q\\1', defenderStatus: 'removed' },
    });
  });

  it('does not take the same report for a change when the device clock runs ahead', async () => {
    const ahead = { ...found, initialDetectionTime: '2099-01-01T00:00:00Z', statusChangedTime: '2099-01-01T00:00:00Z' };
    const at = (time: string, d: DefenderDetection) => inOrg(a.orgId, () => upsertDefenderDetections(a, [d], new Date(time)));
    expect(await at('2026-12-27T10:00:00Z', ahead)).toBe(1);
    await getTestDb().update(securityThreats).set({ status: 'removed' }).where(eq(securityThreats.deviceId, a.id));
    expect(await at('2026-12-27T10:15:00Z', ahead)).toBe(0);
    expect((await stored(a))[0]!.status).toBe('removed');
    // A real change still counts, by its code or by its time.
    expect(await at('2026-12-27T10:30:00Z', { ...ahead, statusId: 3 })).toBe(1);
    expect(await at('2026-12-27T10:45:00Z', { ...ahead, statusId: 3, statusChangedTime: '2099-01-02T00:00:00Z' })).toBe(1);
  });

  it('counts only detections with a file path in the security score', async () => {
    await submit(a, found, { ...found, detectionId: '{D2}', resources: ['regkey:_HKLM\\Run'] });
    await getTestDb().insert(securityThreats).values({
      deviceId: a.id, orgId: a.orgId, provider: 'breeze', threatName: 'Own scan', severity: 'high', status: 'detected', detectedAt: new Date(),
    });
    await inOrg(a.orgId, () => computeAndPersistOrgSecurityPosture(a.orgId));
    const posture = await inOrg(a.orgId, () => getLatestSecurityPostureForDevice(a.id));
    expect(posture!.factors.av_health.evidence?.activeThreats).toBe(2);
  });

  it('gives two devices their own rows, and RLS refuses a row for another org', async () => {
    await submit(a, found);
    await submit(b, found);
    expect((await stored(a))[0]!.id).not.toBe((await stored(b))[0]!.id);
    await expect(inOrg(a.orgId, () => upsertDefenderDetections(b, [{ ...found, detectionId: '{D9}' }]))).rejects.toThrow();
    expect(await stored(b)).toHaveLength(1);
  });

  it('shows the detections in the incidents feed of the own org only', async () => {
    await submit(a, quarantined);
    await submit(b, { ...found, threatName: 'Other org' });
    const { rows, total } = await feed(a.orgId);
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      kind: 'finding', source: 'windows_defender', title: 'Trojan:Win32/Test', severity: 'p1',
      edrStatus: 'quarantined', deviceId: a.id, detectedAt: '2026-12-20T10:00:00.000Z', linkOut: null,
    });
    expect((await feed(a.orgId, { source: 'windows_defender' })).total).toBe(1);
    expect((await feed(a.orgId, { source: 'huntress' })).total).toBe(0);
  });

  it('leaves threats of the Breeze scanner out of the feed', async () => {
    await getTestDb().insert(securityThreats).values({
      deviceId: a.id, orgId: a.orgId, provider: 'breeze', threatName: 'Own scan', severity: 'high', status: 'detected', detectedAt: new Date(),
    });
    expect((await feed(a.orgId)).total).toBe(0);
  });

  it('follows the site limits and the devices permission of the caller', async () => {
    const other = await newDevice('host-c', a.orgId);
    await submit(a, found);
    await submit(other, found);
    const limited = await feed(a.orgId, { allowedDeviceIds: [a.id], allowedSiteIds: [] });
    expect(limited.rows.map((r) => r.deviceId)).toEqual([a.id]);
    expect((await feed(a.orgId, { allowedDeviceIds: [], allowedSiteIds: [] })).total).toBe(0);
    expect((await feed(a.orgId, { hasDevicesRead: false })).total).toBe(0);
  });
});
