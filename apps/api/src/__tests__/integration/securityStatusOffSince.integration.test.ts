/**
 * Since when real-time protection is off (#14505), over real reports: what the
 * ingest stores, and what an antivirus monitor with a duration makes of it.
 */
import './setup';
import { getTestDb } from './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { devices, securityStatus } from '../../db/schema';
import { upsertSecurityStatusForDevice } from '../../routes/agents/helpers';
import { antivirusHandler } from '../../services/alertConditions/handlers/antivirus';
import { antivirusKind } from '../../services/monitors/kinds/antivirus';
import { createOrganization, createPartner, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const at = (minute: number) => new Date(Date.UTC(2027, 0, 5, 10, minute));

describe('security_status.real_time_protection_off_since', () => {
  let deviceId: string;
  let orgId: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const partner = await createPartner();
    orgId = (await createOrganization({ partnerId: partner.id })).id;
    const site = await createSite({ orgId });
    const [device] = await getTestDb().insert(devices).values({
      orgId, siteId: site.id, agentId: crypto.randomUUID(), hostname: 'av-1',
      osType: 'windows', osVersion: '11', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
    }).returning({ id: devices.id });
    deviceId = device!.id;
  });
  afterEach(() => { vi.useRealTimers(); });

  async function report(minute: number, realTimeProtection: boolean | undefined): Promise<Date | null> {
    vi.setSystemTime(at(minute));
    await withSystemDbAccessContext(() =>
      upsertSecurityStatusForDevice(deviceId, orgId, { provider: 'windows_defender', realTimeProtection }));
    const [row] = await getTestDb().select().from(securityStatus).where(eq(securityStatus.deviceId, deviceId));
    return row!.realTimeProtectionOffSince;
  }
  const alerts = async () => (await withSystemDbAccessContext(() => antivirusHandler.evaluate(
    antivirusKind.toAlertCondition({ check: 'not_protected', durationMinutes: 15 }, { monitorId: 'monitor' }), deviceId,
  ))).passed;

  runDb('keeps the first "off" and starts over after "on" and after "not known"', async () => {
    expect(await report(0, false)).toEqual(at(0));
    expect(await report(5, false)).toEqual(at(0));
    expect(await report(10, true)).toBeNull();
    expect(await report(15, false)).toEqual(at(15));
    expect(await report(20, undefined)).toBeNull();
    expect(await report(25, false)).toEqual(at(25));
  });

  runDb('starts with the next report for a row from before the column', async () => {
    await report(0, false);
    await getTestDb().update(securityStatus).set({ realTimeProtectionOffSince: null }).where(eq(securityStatus.deviceId, deviceId));
    expect(await report(5, false)).toEqual(at(5));
  });

  runDb('a monitor for 15 minutes ignores a short drop and a device that went away', async () => {
    await report(0, false);
    await report(5, true);
    await report(10, false);
    await report(20, false);
    expect(await alerts()).toBe(false);
    vi.setSystemTime(at(59));
    expect(await alerts()).toBe(false);
    await report(25, false);
    expect(await alerts()).toBe(true);
    await report(30, true);
    expect(await alerts()).toBe(false);
  });
});
