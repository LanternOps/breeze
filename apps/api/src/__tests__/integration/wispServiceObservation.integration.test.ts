/**
 * #12956 W03b Task 4 (B12; plan D6 "Observation"; wave map C11 term 15) —
 * "recently observed down", on a live database: the newest service-only
 * reading of the named service, stopped, from −60 s to 600 s old by the
 * database clock in the column's frame, with no automatic restart; two newest
 * readings that tie are refused if their statuses differ or either records an
 * automatic restart. The consent carries the name the agent is sent.
 *
 * Per-test fixtures (`./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  readWispServiceObservation,
  wispObservationWindowSql,
  type WispServiceObservation,
} from '../../services/wisp/serviceObservation';
import { armActing, asSystem, checkRow, evaluate, seedWorld, setKill, type UnattendedWorld } from './wispUnattendedFixtures';

afterEach(async () => {
  vi.unstubAllEnvs();
  await setKill(false);
});

/** A world with no reading yet; the cases seed their own. */
async function world(opts: Parameters<typeof seedWorld>[0] = {}): Promise<UnattendedWorld> {
  const w = await seedWorld({ reading: false, ...opts });
  armActing(w.orgId);
  return w;
}

function observe(w: UnattendedWorld, serviceName = w.serviceName): Promise<WispServiceObservation> {
  return asSystem(() => readWispServiceObservation({ orgId: w.orgId, deviceId: w.deviceId, serviceName, osType: w.os }));
}

async function reasonOf(w: UnattendedWorld): Promise<string> {
  const o = await observe(w);
  return o.ok ? 'ok' : o.reason;
}

/** One timestamp in the column's frame, `offsetSec` from the database clock. */
async function stamp(offsetSec: number): Promise<string> {
  const rows = (await getTestDb().execute(sql`
    SELECT CAST(clock_timestamp() + make_interval(secs => ${offsetSec}::double precision) AS timestamp)::text AS at`)) as unknown as Array<{ at: string }>;
  return rows[0]!.at;
}

describe('age bounds: −60 s to 600 s inclusive, on the exact interval by the database clock', () => {
  it.each([
    [-599.5, 'ok'],
    [-600.5, 'observation:stale'],
    [-601, 'observation:stale'],
    [60, 'ok'],
    [61, 'observation:future'],
  ] as const)('a stopped reading at %d s → %s', async (offset, expected) => {
    const w = await world();
    await checkRow(w, w.serviceName, 'stopped', offset);
    expect(await reasonOf(w)).toBe(expected);
  });

  it.each([
    ['600 s exactly', '2026-01-01 00:10:00', 'ok'],
    ['600.9 s', '2026-01-01 00:10:00.9', 'stale'],
    ['600.000001 s', '2026-01-01 00:10:00.000001', 'stale'],
    ['−60 s exactly', '2025-12-31 23:59:00', 'ok'],
    ['−60.5 s', '2025-12-31 23:58:59.5', 'future'],
  ] as const)('the window judged at one database instant: a reading %s old → %s', async (_label, readAt, expected) => {
    // The statement's own judgment, applied to a reading stamped 2026-01-01 00:00:00 and read at `readAt`.
    const age = sql`(CAST(${readAt} AS timestamp) - CAST('2026-01-01 00:00:00' AS timestamp))`;
    const rows = (await getTestDb().execute(sql`SELECT ${wispObservationWindowSql(age)} AS verdict`)) as unknown as Array<{ verdict: string }>;
    expect(rows[0]!.verdict).toBe(expected);
  });

  it('the age is returned with the reading', async () => {
    const w = await world();
    await checkRow(w, w.serviceName, 'stopped', -120);
    const o = await observe(w);
    expect(o).toMatchObject({ ok: true, status: 'stopped' });
    if (o.ok) {
      expect(o.ageSeconds).toBeGreaterThanOrEqual(120);
      expect(o.ageSeconds).toBeLessThanOrEqual(125);
    }
  });
});

describe('what the newest reading must be', () => {
  it('no reading → observation:none', async () => {
    const w = await world();
    expect(await reasonOf(w)).toBe('observation:none');
  });

  it('newest running → observation:not_stopped', async () => {
    const w = await world();
    await checkRow(w, w.serviceName, 'stopped', -60);
    await checkRow(w, w.serviceName, 'running', -10);
    expect(await reasonOf(w)).toBe('observation:not_stopped');
  });

  it('newest stopped with an automatic restart recorded → observation:auto_restart', async () => {
    const w = await world();
    await checkRow(w, w.serviceName, 'stopped', -10, { attempted: true });
    expect(await reasonOf(w)).toBe('observation:auto_restart');
  });

  it('a newer PROCESS row of the same name is ignored', async () => {
    const w = await world();
    await checkRow(w, w.serviceName, 'stopped', -60);
    await checkRow(w, w.serviceName, 'running', -5, { watchType: 'process' });
    expect(await reasonOf(w)).toBe('ok');
  });
});

describe('ties on the newest timestamp', () => {
  it('same status, one with an automatic-restart flag → observation:tie', async () => {
    const w = await world();
    const at = await stamp(-30);
    await checkRow(w, w.serviceName, 'stopped', 0, { at });
    await checkRow(w, w.serviceName, 'stopped', 0, { at, attempted: true });
    expect(await reasonOf(w)).toBe('observation:tie');
  });

  it('differing statuses → observation:tie', async () => {
    const w = await world();
    const at = await stamp(-30);
    await checkRow(w, w.serviceName, 'stopped', 0, { at });
    await checkRow(w, w.serviceName, 'running', 0, { at });
    expect(await reasonOf(w)).toBe('observation:tie');
  });

  it('same status, no flag → admitted', async () => {
    const w = await world();
    const at = await stamp(-30);
    await checkRow(w, w.serviceName, 'stopped', 0, { at });
    await checkRow(w, w.serviceName, 'stopped', 0, { at });
    expect(await reasonOf(w)).toBe('ok');
  });
});

describe('the name the agent is sent', () => {
  it('Linux: a proposal for nginx.service reads nginx and is sent as nginx', async () => {
    const w = await world({ os: 'linux', serviceName: 'nginx.service', partnerNames: ['nginx'], orgNames: ['nginx.service'] });
    await checkRow(w, 'nginx', 'stopped', -20);
    const result = await evaluate(w.intentId);
    expect(result).toMatchObject({ ok: true, consent: { serviceName: 'nginx.service', dispatchName: 'nginx', deviceOsType: 'linux' } });
  });

  it('Linux: a proposal for nginx.service with the reading stored as nginx.service: the same unit, sent as nginx', async () => {
    const w = await world({ os: 'linux', serviceName: 'nginx.service', partnerNames: ['nginx'], orgNames: ['nginx'] });
    await checkRow(w, 'nginx.service', 'stopped', -20);
    expect(await evaluate(w.intentId)).toMatchObject({ ok: true, consent: { serviceName: 'nginx.service', dispatchName: 'nginx' } });
  });

  it('Linux: foo.service.service is not the unit foo.service; a stopped foo.service is no evidence for it', async () => {
    const names = ['foo.service.service'];
    const w = await world({ os: 'linux', serviceName: 'foo.service.service', partnerNames: names, orgNames: names });
    await checkRow(w, 'foo.service', 'stopped', -20);
    expect(await reasonOf(w)).toBe('observation:none');
    expect(await evaluate(w.intentId)).toEqual({ ok: false, reason: 'observation:none' });
  });

  it('Linux: foo.service.service read under its own stored name is sent as foo.service', async () => {
    const names = ['foo.service.service'];
    const w = await world({ os: 'linux', serviceName: 'foo.service.service', partnerNames: names, orgNames: names });
    await checkRow(w, 'foo.service.service', 'stopped', -20);
    expect(await evaluate(w.intentId)).toMatchObject({ ok: true, consent: { dispatchName: 'foo.service' } });
  });

  it('Linux: nginx is not Nginx (case-sensitive)', async () => {
    const w = await world({ os: 'linux', serviceName: 'nginx', partnerNames: ['nginx'], orgNames: ['nginx'] });
    await checkRow(w, 'Nginx', 'stopped', -20);
    expect(await reasonOf(w)).toBe('observation:none');
  });

  it('Windows: a stored name in another case is the same service', async () => {
    const w = await world();
    await checkRow(w, 'SPOOLER', 'stopped', -20);
    expect(await reasonOf(w)).toBe('ok');
  });
});
