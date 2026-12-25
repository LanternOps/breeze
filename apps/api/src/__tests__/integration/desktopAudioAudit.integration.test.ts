/**
 * Live-Postgres proof for recordDesktopAudioReport (services/desktopAudioAudit.ts):
 * the row is written through the breeze_app pool under system scope (FORCE
 * RLS), only for a session of the reporting device, once per segment and n,
 * and the row limit holds with its one closing `session_audio_disabled`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import './setup';
import { getTestDb } from './setup';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { auditLogs, remoteSessions } from '../../db/schema';
import { recordDesktopAudioReport } from '../../services/desktopAudioAudit';

const hasDb = !!process.env.DATABASE_URL;
const SEGMENT = 'ab'.repeat(16);

let env: TestEnvironment;
let deviceId: string;
let otherDeviceId: string;
let sessionId: string;

const report = (n: number, enabled: boolean, segmentId = SEGMENT) =>
  recordDesktopAudioReport({ sessionId, deviceId, audio: { segmentId, n, enabled } });

const auditRows = () => getTestDb().select().from(auditLogs).where(and(
  eq(auditLogs.resourceType, 'remote_session'),
  eq(auditLogs.resourceId, sessionId),
));

describe.runIf(hasDb)('recordDesktopAudioReport (live DB)', () => {
  beforeEach(async () => {
    env = await setupTestEnvironment();
    deviceId = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
    otherDeviceId = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
    sessionId = randomUUID();
    await getTestDb().insert(remoteSessions).values({
      id: sessionId, deviceId, orgId: env.organization.id, userId: env.user.id,
      type: 'desktop', status: 'active', iceCandidates: [],
    });
  });

  it('writes one row per switch, in the session\'s organization, attributed to the device', async () => {
    await expect(report(1, true)).resolves.toBe('recorded');
    await expect(report(2, false)).resolves.toBe('recorded');

    const rows = await auditRows();
    expect(rows.map((r) => r.action).sort()).toEqual(['session_audio_disabled', 'session_audio_enabled']);
    for (const row of rows) {
      expect(row).toMatchObject({ orgId: env.organization.id, actorType: 'agent', actorId: deviceId, result: 'success' });
      expect(row.details).toMatchObject({ sessionId, segmentId: SEGMENT, deviceId, sessionOwnerId: env.user.id });
    }
  });

  it('gives one row for the same report twice, also when both arrive together', async () => {
    const outcomes = await Promise.all([report(1, true), report(1, true)]);
    expect(outcomes.sort()).toEqual(['duplicate', 'recorded']);
    await expect(report(1, true)).resolves.toBe('duplicate');
    expect(await auditRows()).toHaveLength(1);
    // The same n in a later segment is another report.
    await expect(report(1, true, 'cd'.repeat(16))).resolves.toBe('recorded');
    expect(await auditRows()).toHaveLength(2);
  });

  it('waits for the write in progress for the same session before it decides', async () => {
    let settled = false;
    let waiting: Promise<string> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'session-audio:' + sessionId}, 0))`);
      waiting = report(1, true).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(false);
    });
    await expect(waiting).resolves.toBe('recorded');
    expect(await auditRows()).toHaveLength(1);
  });

  it('refuses a session of another device', async () => {
    await expect(recordDesktopAudioReport({
      sessionId, deviceId: otherDeviceId, audio: { segmentId: SEGMENT, n: 1, enabled: true },
    })).resolves.toBe('unknown_session');
    expect(await auditRows()).toHaveLength(0);
  });

  it('keeps 60 rows, plus one closing switched-off row', async () => {
    for (let n = 1; n <= 60; n++) await report(n, n % 2 === 1);
    await expect(report(61, true)).resolves.toBe('limit');
    expect(await auditRows()).toHaveLength(60);
    await expect(report(62, false)).resolves.toBe('recorded');
    await expect(report(62, false)).resolves.toBe('duplicate');
    await expect(report(63, true)).resolves.toBe('limit');
    await expect(report(64, false)).resolves.toBe('limit');

    const rows = await auditRows();
    expect(rows).toHaveLength(61);
    const closing = rows.filter((r) => (r.details as { rowLimitReached?: boolean }).rowLimitReached);
    expect(closing).toHaveLength(1);
    expect(closing[0]).toMatchObject({ action: 'session_audio_disabled' });
    expect(closing[0]!.details).toMatchObject({ n: 62 });
  });
});
