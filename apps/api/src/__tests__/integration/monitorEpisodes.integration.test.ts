/**
 * monitor_episodes / monitor_device_state — live RLS, the open-episode partial
 * unique, the recurrence latch and the FK cascades (#5287 W03 / #5290).
 *
 * `rls-coverage.integration.test.ts` proves the policies EXIST by reading
 * pg_catalog; only driving the real postgres.js connection as `breeze_app`
 * under FORCE RLS proves they ENFORCE anything, which is what this suite is
 * for. The latch/pause cases additionally exercise `episodeService` against a
 * real database, where the `FOR UPDATE` lock and the partial unique index are
 * real rather than mocked.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { getTestDb } from './setup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  devices,
  monitorDefinitions,
  monitorDeviceState,
  monitorEpisodes,
} from '../../db/schema';
import { pgErrorCode } from '../../utils/pgErrors';
import { createOrganization, createPartner, createSite } from './db-utils';
import {
  UNCHANGED_EVALUATION_REFRESH_MS,
  recordMonitorEvaluation,
  detachMonitorFromDevice,
  type MonitorObservation,
} from '../../services/monitors/episodeService';
import { resetMonitorEscalation } from '../../services/monitors/episodeReset';
import type { AuthContext } from '../../middleware/auth';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

function orgContext(orgId: string, currentPartnerId: string | null): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    userId: null,
    currentPartnerId,
  };
}

async function expectSqlState(fn: () => Promise<unknown>, code: string): Promise<void> {
  let raised: unknown;
  try {
    await fn();
  } catch (err) {
    raised = err;
  }
  expect(raised, `expected SQLSTATE ${code}, but the statement succeeded`).toBeDefined();
  expect(pgErrorCode(raised)).toBe(code);
}

let deviceSeq = 0;

async function seedDevice(orgId: string, siteId: string): Promise<string> {
  deviceSeq += 1;
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `agent-ep-${Date.now()}-${deviceSeq}`,
      hostname: `ep-host-${deviceSeq}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x64',
      agentVersion: '1.0.0',
    })
    .returning({ id: devices.id });
  return device!.id;
}

async function seedMonitor(owner: {
  orgId?: string | null;
  partnerId?: string | null;
  recurrenceThreshold?: number | null;
  recurrenceWindowHours?: number | null;
  pauseResponsesOnEscalation?: boolean;
}): Promise<string> {
  const [row] = await getTestDb()
    .insert(monitorDefinitions)
    .values({
      orgId: owner.orgId ?? null,
      partnerId: owner.partnerId ?? null,
      name: `monitor-${Math.random().toString(36).slice(2, 10)}`,
      kind: 'cpu',
      condition: { operator: 'gt', value: 90 },
      severity: 'high',
      recurrenceThreshold: owner.recurrenceThreshold ?? null,
      recurrenceWindowHours: owner.recurrenceWindowHours ?? null,
      pauseResponsesOnEscalation: owner.pauseResponsesOnEscalation ?? true,
    })
    .returning({ id: monitorDefinitions.id });
  return row!.id;
}

function monitorArg(
  id: string,
  over: { recurrenceThreshold?: number | null; recurrenceWindowHours?: number | null; pauseResponsesOnEscalation?: boolean } = {},
) {
  return {
    id,
    recurrenceThreshold: over.recurrenceThreshold ?? null,
    recurrenceWindowHours: over.recurrenceWindowHours ?? null,
    pauseResponsesOnEscalation: over.pauseResponsesOnEscalation ?? true,
  } as never;
}

const createdPartnerIds: string[] = [];
const createdOrgIds: string[] = [];
const createdMonitorIds: string[] = [];

afterEach(async () => {
  const partnerIds = [...new Set(createdPartnerIds)];
  const orgIds = [...new Set(createdOrgIds)];
  const monitorIds = [...new Set(createdMonitorIds)];
  createdPartnerIds.length = 0;
  createdOrgIds.length = 0;
  createdMonitorIds.length = 0;
  await withDbAccessContext(SYSTEM_CTX, async () => {
    if (monitorIds.length > 0) {
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.id, monitorIds));
    }
    if (orgIds.length > 0) {
      await db.delete(devices).where(inArray(devices.orgId, orgIds));
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.orgId, orgIds));
    }
    if (partnerIds.length > 0) {
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.partnerId, partnerIds));
    }
  });
});

interface Fixture {
  partnerA: string;
  partnerB: string;
  orgA: string;
  orgB: string;
  deviceA: string;
  deviceA2: string;
  deviceB: string;
}

async function fixture(): Promise<Fixture> {
  const partnerA = await createPartner();
  const partnerB = await createPartner();
  const orgA = await createOrganization({ partnerId: partnerA.id });
  const orgB = await createOrganization({ partnerId: partnerB.id });
  createdPartnerIds.push(partnerA.id, partnerB.id);
  createdOrgIds.push(orgA.id, orgB.id);
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  return {
    partnerA: partnerA.id,
    partnerB: partnerB.id,
    orgA: orgA.id,
    orgB: orgB.id,
    deviceA: await seedDevice(orgA.id, siteA.id),
    deviceA2: await seedDevice(orgA.id, siteA.id),
    deviceB: await seedDevice(orgB.id, siteB.id),
  };
}

async function openEpisodesFor(monitorId: string, deviceId: string) {
  return withDbAccessContext(SYSTEM_CTX, () =>
    db
      .select()
      .from(monitorEpisodes)
      .where(and(eq(monitorEpisodes.monitorId, monitorId), eq(monitorEpisodes.deviceId, deviceId))),
  );
}

async function stateFor(monitorId: string, deviceId: string) {
  const [row] = await withDbAccessContext(SYSTEM_CTX, () =>
    db
      .select()
      .from(monitorDeviceState)
      .where(
        and(eq(monitorDeviceState.monitorId, monitorId), eq(monitorDeviceState.deviceId, deviceId)),
      ),
  );
  return row;
}

beforeEach(() => {
  deviceSeq = 0;
});

describe('monitor episode tenancy (#5290)', () => {
  it('a cross-tenant forge of monitor_episodes fails as breeze_app', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    // Org B's session forging a row for org A's device.
    await expectSqlState(
      () =>
        withDbAccessContext(orgContext(f.orgB, f.partnerB), () =>
          db.insert(monitorEpisodes).values({
            monitorId,
            deviceId: f.deviceA,
            orgId: f.orgA,
          }),
        ),
      '42501',
    );
  });

  it('a cross-tenant forge of monitor_device_state fails as breeze_app', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    await expectSqlState(
      () =>
        withDbAccessContext(orgContext(f.orgB, f.partnerB), () =>
          db.insert(monitorDeviceState).values({
            monitorId,
            deviceId: f.deviceA,
            orgId: f.orgA,
          }),
        ),
      '42501',
    );
  });

  it('an org session cannot read another org\'s episodes', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    await withDbAccessContext(SYSTEM_CTX, () =>
      recordMonitorEvaluation({
        monitor: monitorArg(monitorId),
        deviceId: f.deviceA,
        orgId: f.orgA,
        observation: 'breach',
      }),
    );

    const seenByB = await withDbAccessContext(orgContext(f.orgB, f.partnerB), () =>
      db.select().from(monitorEpisodes).where(eq(monitorEpisodes.monitorId, monitorId)),
    );
    expect(seenByB).toHaveLength(0);

    const seenByA = await withDbAccessContext(orgContext(f.orgA, f.partnerA), () =>
      db.select().from(monitorEpisodes).where(eq(monitorEpisodes.monitorId, monitorId)),
    );
    expect(seenByA).toHaveLength(1);
  });

  it('the partial unique index refuses a SECOND open episode for the same pair', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    await withDbAccessContext(SYSTEM_CTX, () =>
      db.insert(monitorEpisodes).values({ monitorId, deviceId: f.deviceA, orgId: f.orgA }),
    );

    await expectSqlState(
      () =>
        withDbAccessContext(SYSTEM_CTX, () =>
          db.insert(monitorEpisodes).values({ monitorId, deviceId: f.deviceA, orgId: f.orgA }),
        ),
      '23505',
    );
  });

  it('a partner-wide monitor breaching on two orgs writes each episode with the DEVICE org', async () => {
    const f = await fixture();
    // One partner-wide monitor; devices in two DIFFERENT partners' orgs would
    // never share one, so use partnerA and a second org under it.
    const monitorId = await seedMonitor({ partnerId: f.partnerA });
    createdMonitorIds.push(monitorId);
    const orgA2 = await createOrganization({ partnerId: f.partnerA });
    createdOrgIds.push(orgA2.id);
    const siteA2 = await createSite({ orgId: orgA2.id });
    const deviceA3 = await seedDevice(orgA2.id, siteA2.id);

    await withDbAccessContext(SYSTEM_CTX, async () => {
      await recordMonitorEvaluation({
        monitor: monitorArg(monitorId),
        deviceId: f.deviceA,
        orgId: f.orgA,
        observation: 'breach',
      });
      await recordMonitorEvaluation({
        monitor: monitorArg(monitorId),
        deviceId: deviceA3,
        orgId: orgA2.id,
        observation: 'breach',
      });
    });

    const rows = await withDbAccessContext(SYSTEM_CTX, () =>
      db.select().from(monitorEpisodes).where(eq(monitorEpisodes.monitorId, monitorId)),
    );
    expect(rows).toHaveLength(2);
    // The monitor's own org_id is NULL; every episode still carries a real org.
    expect(new Set(rows.map((r) => r.orgId))).toEqual(new Set([f.orgA, orgA2.id]));
  });
});

describe('recurrence latch and pause (#5290)', () => {
  it('latches once at the threshold and pauses responses for that device only', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({
      orgId: f.orgA,
      recurrenceThreshold: 2,
      recurrenceWindowHours: 24,
    });
    createdMonitorIds.push(monitorId);

    await withDbAccessContext(SYSTEM_CTX, async () => {
      const m = monitorArg(monitorId, { recurrenceThreshold: 2, recurrenceWindowHours: 24 });
      // Device A: breach → recover → breach (two episodes in the window).
      const first = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      expect(first.latched).toBe(false);
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'ok' });
      const second = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      expect(second.latched).toBe(true);
      expect(second.episodesInWindow).toBe(2);
      expect(second.responsesPaused).toBe(true);

      // A third breach on the same pair must NOT re-latch.
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'ok' });
      const third = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      expect(third.latched).toBe(false);

      // The SIBLING device of the same monitor is untouched.
      const sibling = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA2, orgId: f.orgA, observation: 'breach' });
      expect(sibling.latched).toBe(false);
      expect(sibling.responsesPaused).toBe(false);
    });

    expect((await stateFor(monitorId, f.deviceA))?.responsesPaused).toBe(true);
    expect((await stateFor(monitorId, f.deviceA2))?.responsesPaused).toBe(false);
  });

  it('an unknown observation never opens or closes an episode', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    await withDbAccessContext(SYSTEM_CTX, async () => {
      const m = monitorArg(monitorId);
      const none = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'unknown' });
      expect(none.episodeId).toBeNull();
      expect(none.episodeOpened).toBe(false);

      const opened = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      const stale = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'unknown' });
      expect(stale.episodeClosed).toBe(false);
      expect(stale.episodeId).toBe(opened.episodeId);
    });

    const open = await withDbAccessContext(SYSTEM_CTX, () =>
      db
        .select()
        .from(monitorEpisodes)
        .where(and(eq(monitorEpisodes.monitorId, monitorId), isNull(monitorEpisodes.endedAt))),
    );
    expect(open).toHaveLength(1);
  });

  it('reset resumes responses and the next breach opens a fresh episode', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({
      orgId: f.orgA,
      recurrenceThreshold: 2,
      recurrenceWindowHours: 24,
    });
    createdMonitorIds.push(monitorId);
    const m = monitorArg(monitorId, { recurrenceThreshold: 2, recurrenceWindowHours: 24 });

    await withDbAccessContext(SYSTEM_CTX, async () => {
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'ok' });
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
    });
    expect((await stateFor(monitorId, f.deviceA))?.escalatedAt).not.toBeNull();

    const auth = {
      user: { id: null },
      orgCondition: () => undefined,
    } as unknown as AuthContext;
    const result = await withDbAccessContext(orgContext(f.orgA, f.partnerA), () =>
      resetMonitorEscalation({ monitorId, deviceId: f.deviceA, auth }),
    );
    expect(result).toEqual({ reset: true });

    const afterReset = await stateFor(monitorId, f.deviceA);
    expect(afterReset?.escalatedAt).toBeNull();
    expect(afterReset?.responsesPaused).toBe(false);
    expect(afterReset?.episodesInWindow).toBe(0);
    // The OPEN episode is deliberately left open — a device still in breach is
    // still in breach.
    expect(afterReset?.currentEpisodeId).not.toBeNull();

    // A second reset on a pair that is no longer escalated reports false.
    const again = await withDbAccessContext(orgContext(f.orgA, f.partnerA), () =>
      resetMonitorEscalation({ monitorId, deviceId: f.deviceA, auth }),
    );
    expect(again).toEqual({ reset: false });
  });

  it('a reset really restarts the window: the next breach does NOT immediately re-latch', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({
      orgId: f.orgA,
      recurrenceThreshold: 2,
      recurrenceWindowHours: 24,
    });
    createdMonitorIds.push(monitorId);
    const m = monitorArg(monitorId, { recurrenceThreshold: 2, recurrenceWindowHours: 24 });

    await withDbAccessContext(SYSTEM_CTX, async () => {
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'ok' });
      const latched = await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
      expect(latched.latched).toBe(true);
    });

    const auth = { user: { id: null }, orgCondition: () => undefined } as unknown as AuthContext;
    await withDbAccessContext(orgContext(f.orgA, f.partnerA), () =>
      resetMonitorEscalation({ monitorId, deviceId: f.deviceA, auth }),
    );

    // Both pre-reset episodes are still inside the 24h window. Without the
    // reset_at floor in the window recompute, this single new breach would
    // count 3 >= 2 and re-latch immediately, making the reset useless.
    const after = await withDbAccessContext(SYSTEM_CTX, async () => {
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'ok' });
      return recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
    });

    expect(after.episodesInWindow).toBe(1);
    expect(after.latched).toBe(false);
    expect((await stateFor(monitorId, f.deviceA))?.responsesPaused).toBe(false);

    // Two NEW post-reset episodes still latch, so the counter is restarted, not disabled.
    const relatched = await withDbAccessContext(SYSTEM_CTX, async () => {
      await recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'ok' });
      return recordMonitorEvaluation({ monitor: m, deviceId: f.deviceA, orgId: f.orgA, observation: 'breach' });
    });
    expect(relatched.latched).toBe(true);
  });

  it('detachMonitorFromDevice closes the open episode as monitor_detached', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    await withDbAccessContext(SYSTEM_CTX, async () => {
      await recordMonitorEvaluation({
        monitor: monitorArg(monitorId),
        deviceId: f.deviceA,
        orgId: f.orgA,
        observation: 'breach',
      });
      await detachMonitorFromDevice(monitorId, f.deviceA);
    });

    const rows = await openEpisodesFor(monitorId, f.deviceA);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.endReason).toBe('monitor_detached');
    expect(rows[0]!.endedAt).not.toBeNull();
    expect((await stateFor(monitorId, f.deviceA))?.currentEpisodeId).toBeNull();
  });
});

/**
 * #13815 — an evaluation that changes nothing must not write the state row on
 * every sweep. `xmin` is the transaction that wrote the row's current version,
 * so an unchanged `xmin` proves no UPDATE (and no INSERT … ON CONFLICT lock
 * upgrade) touched it. Each evaluation runs in its OWN context, as each rule
 * does in production, so every write would show up as a new `xmin`.
 */
describe('unchanged evaluations do not rewrite monitor_device_state (#13815)', () => {
  async function evaluateAt(
    monitorId: string,
    deviceId: string,
    orgId: string,
    observation: MonitorObservation,
    now: Date,
  ) {
    return withDbAccessContext(SYSTEM_CTX, () =>
      recordMonitorEvaluation({ monitor: monitorArg(monitorId), deviceId, orgId, observation, now }),
    );
  }

  async function rowVersion(monitorId: string, deviceId: string): Promise<string> {
    const rows = await getTestDb().execute<{ v: string }>(sql`
      SELECT xmin::text AS v FROM monitor_device_state
      WHERE monitor_id = ${monitorId} AND device_id = ${deviceId}`);
    const v = (rows as unknown as Array<{ v: string }>)[0]?.v;
    expect(v, 'state row exists').toBeDefined();
    return v!;
  }

  const minutes = (base: Date, n: number) => new Date(base.getTime() + n * 60 * 1000);

  it('repeated ok evaluations write the row once, then refresh it once after the interval', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);
    const t0 = new Date(Date.now() - 60 * 60 * 1000);

    await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', t0);
    const first = await rowVersion(monitorId, f.deviceA);
    expect((await stateFor(monitorId, f.deviceA))?.lastEvaluatedAt?.getTime()).toBe(t0.getTime());

    for (let n = 1; n <= 5; n += 1) {
      const result = await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(t0, n));
      expect(result).toEqual({
        episodeId: null, episodeOpened: false, episodeClosed: false, episodesInWindow: 0,
        latched: false, needsEscalationAlert: false, responsesPaused: false,
      });
    }
    expect(await rowVersion(monitorId, f.deviceA)).toBe(first);
    expect((await stateFor(monitorId, f.deviceA))?.lastEvaluatedAt?.getTime()).toBe(t0.getTime());

    // Past the interval: exactly one refresh of the evaluation time.
    const refreshAt = new Date(t0.getTime() + UNCHANGED_EVALUATION_REFRESH_MS + 60 * 1000);
    await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', refreshAt);
    const refreshed = await rowVersion(monitorId, f.deviceA);
    expect(refreshed).not.toBe(first);
    const after = await stateFor(monitorId, f.deviceA);
    expect(after?.lastEvaluatedAt?.getTime()).toBe(refreshAt.getTime());
    expect(after?.updatedAt?.getTime()).toBe(refreshAt.getTime());
    expect(after?.lastState).toBe('ok');
    expect(after?.currentEpisodeId).toBeNull();

    await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(refreshAt, 1));
    expect(await rowVersion(monitorId, f.deviceA)).toBe(refreshed);
  });

  it('ok → breach → breach → ok behaves as before; every breach still writes under the lock', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);
    const t0 = new Date(Date.now() - 60 * 60 * 1000);

    await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', t0);

    const opened = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', minutes(t0, 1));
    expect(opened.episodeOpened).toBe(true);
    expect(opened.episodeId).toBeTruthy();
    const breachVersion = await rowVersion(monitorId, f.deviceA);

    const continuing = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', minutes(t0, 2));
    expect(continuing).toEqual({
      episodeId: opened.episodeId, episodeOpened: false, episodeClosed: false, episodesInWindow: 0,
      latched: false, needsEscalationAlert: false, responsesPaused: false,
    });
    // A continuing breach is NOT on the fast path: it locks and writes, as before.
    expect(await rowVersion(monitorId, f.deviceA)).not.toBe(breachVersion);
    expect((await stateFor(monitorId, f.deviceA))?.lastEvaluatedAt?.getTime()).toBe(minutes(t0, 2).getTime());
    expect(await openEpisodesFor(monitorId, f.deviceA)).toHaveLength(1);

    const recovered = await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(t0, 3));
    expect(recovered.episodeClosed).toBe(true);
    expect(recovered.episodeId).toBeNull();
    const state = await stateFor(monitorId, f.deviceA);
    expect(state?.lastState).toBe('ok');
    expect(state?.currentEpisodeId).toBeNull();
    expect(state?.lastEvaluatedAt?.getTime()).toBe(minutes(t0, 3).getTime());
    const [episode] = await openEpisodesFor(monitorId, f.deviceA);
    expect(episode?.endReason).toBe('recovered');

    // Back to healthy: the next ok is unchanged again.
    const okVersion = await rowVersion(monitorId, f.deviceA);
    await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(t0, 4));
    expect(await rowVersion(monitorId, f.deviceA)).toBe(okVersion);
  });

  it('unknown transitions are recorded, and a repeated unknown writes nothing', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);
    const t0 = new Date(Date.now() - 60 * 60 * 1000);

    await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', t0);
    await evaluateAt(monitorId, f.deviceA, f.orgA, 'unknown', minutes(t0, 1));
    expect((await stateFor(monitorId, f.deviceA))?.lastState).toBe('unknown');
    const unknownVersion = await rowVersion(monitorId, f.deviceA);

    await evaluateAt(monitorId, f.deviceA, f.orgA, 'unknown', minutes(t0, 2));
    expect(await rowVersion(monitorId, f.deviceA)).toBe(unknownVersion);

    // unknown → breach opens an episode; breach → unknown keeps it open and
    // records the state; a repeated unknown WITH an open episode stays on the
    // locked path too.
    const opened = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', minutes(t0, 3));
    expect(opened.episodeOpened).toBe(true);
    const stale = await evaluateAt(monitorId, f.deviceA, f.orgA, 'unknown', minutes(t0, 4));
    expect(stale.episodeId).toBe(opened.episodeId);
    expect(stale.episodeClosed).toBe(false);
    const openUnknownVersion = await rowVersion(monitorId, f.deviceA);
    const again = await evaluateAt(monitorId, f.deviceA, f.orgA, 'unknown', minutes(t0, 5));
    expect(again.episodeId).toBe(opened.episodeId);
    expect(await rowVersion(monitorId, f.deviceA)).not.toBe(openUnknownVersion);
    const state = await stateFor(monitorId, f.deviceA);
    expect(state?.lastState).toBe('unknown');
    expect(state?.currentEpisodeId).toBe(opened.episodeId);
  });

  it('a continuing breach whose escalation alert is owed still asks for it', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);
    const t0 = new Date(Date.now() - 60 * 60 * 1000);

    const opened = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', t0);
    // A latch whose requires-human alert was never raised.
    await getTestDb().update(monitorDeviceState)
      .set({ escalatedAt: t0, escalationAlertId: null, responsesPaused: true })
      .where(and(eq(monitorDeviceState.monitorId, monitorId), eq(monitorDeviceState.deviceId, f.deviceA)));

    const retry = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', minutes(t0, 1));
    expect(retry.episodeId).toBe(opened.episodeId);
    expect(retry.needsEscalationAlert).toBe(true);
    expect(retry.responsesPaused).toBe(true);
    expect((await stateFor(monitorId, f.deviceA))?.lastEvaluatedAt?.getTime()).toBe(minutes(t0, 1).getTime());
  });

  it('a breach after a detach (last_state breach, no open episode) opens a fresh episode', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);
    const t0 = new Date(Date.now() - 60 * 60 * 1000);

    const first = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', t0);
    await withDbAccessContext(SYSTEM_CTX, () => detachMonitorFromDevice(monitorId, f.deviceA, minutes(t0, 1)));
    const detached = await stateFor(monitorId, f.deviceA);
    expect(detached?.lastState).toBe('breach');
    expect(detached?.currentEpisodeId).toBeNull();

    const reopened = await evaluateAt(monitorId, f.deviceA, f.orgA, 'breach', minutes(t0, 2));
    expect(reopened.episodeOpened).toBe(true);
    expect(reopened.episodeId).not.toBe(first.episodeId);
  });

  describe('a concurrent evaluation of the same pair', () => {
    /**
     * Runs a breach evaluation in its own context and holds that transaction
     * open (row lock held, episode inserted, nothing committed) until
     * `release` is called — the interleaving a sweep job and an on-demand
     * evaluate-device job of the same device can produce.
     */
    function heldBreach(monitorId: string, deviceId: string, orgId: string, now: Date) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let evaluated!: () => void;
      let failed!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => { evaluated = resolve; failed = reject; });
      const done = withDbAccessContext(SYSTEM_CTX, async () => {
        try {
          const result = await recordMonitorEvaluation({ monitor: monitorArg(monitorId), deviceId, orgId, observation: 'breach', now });
          evaluated();
          await gate;
          return result;
        } catch (error) {
          failed(error);
          throw error;
        }
      });
      return { ready, release, done };
    }

    /** Resolves once some session of this database is waiting on a lock. */
    async function someoneWaitsOnALock(timeoutMs = 10_000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const rows = await getTestDb().execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0) > 0) return;
        if (Date.now() > deadline) throw new Error('no session reached a lock wait');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
      return Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms)),
      ]);
    }

    it('an unchanged ok does not wait for a breach that is opening an episode; the next ok closes it', async () => {
      const f = await fixture();
      const monitorId = await seedMonitor({ orgId: f.orgA });
      createdMonitorIds.push(monitorId);
      const t0 = new Date(Date.now() - 2 * 60 * 1000);
      await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', t0);

      const breach = heldBreach(monitorId, f.deviceA, f.orgA, minutes(t0, 1));
      let ok;
      try {
        await breach.ready;
        // The locked path's FOR UPDATE would block here until the breach
        // committed. The fast path answers from the committed (still healthy)
        // row instead, so it must finish while the breach is still held.
        ok = await within(evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(t0, 1)), 5_000, 'the unchanged ok');
      } finally {
        breach.release();
      }
      expect(ok).toEqual({
        episodeId: null, episodeOpened: false, episodeClosed: false, episodesInWindow: 0,
        latched: false, needsEscalationAlert: false, responsesPaused: false,
      });
      const opened = await breach.done;
      expect(opened.episodeOpened).toBe(true);
      expect((await stateFor(monitorId, f.deviceA))?.currentEpisodeId).toBe(opened.episodeId);

      // The next ok sees a changed state, takes the lock and closes it.
      const next = await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(t0, 2));
      expect(next.episodeClosed).toBe(true);
      expect((await stateFor(monitorId, f.deviceA))?.currentEpisodeId).toBeNull();
    });

    it('a stale-time refresh never stamps a row the concurrent breach changed', async () => {
      const f = await fixture();
      const monitorId = await seedMonitor({ orgId: f.orgA });
      createdMonitorIds.push(monitorId);
      const t0 = new Date(Date.now() - 60 * 60 * 1000);
      await evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', t0);

      // The breach stamps t0+1, which is STILL older than the ok's cutoff
      // (t0+31 − 10 min), so the time guard alone would let the refresh
      // through: only the last_state / current_episode_id guards stop it.
      const breachAt = minutes(t0, 1);
      const breach = heldBreach(monitorId, f.deviceA, f.orgA, breachAt);
      let ok;
      try {
        await breach.ready;
        // last_evaluated_at (t0) is stale, so this ok tries its guarded
        // refresh. That UPDATE waits on the breach's row lock, then re-checks
        // its guard against the committed breach row and matches nothing.
        ok = evaluateAt(monitorId, f.deviceA, f.orgA, 'ok', minutes(t0, 31));
        await someoneWaitsOnALock();
      } finally {
        breach.release();
      }
      await breach.done;
      expect((await ok)?.episodeId).toBeNull();

      const state = await stateFor(monitorId, f.deviceA);
      expect(state?.lastState).toBe('breach');
      expect(state?.currentEpisodeId).not.toBeNull();
      expect(state?.lastEvaluatedAt?.getTime()).toBe(breachAt.getTime());
    });
  });
});

describe('cascades (#5290)', () => {
  it('deleting the device removes its episodes and state rows', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });
    createdMonitorIds.push(monitorId);

    await withDbAccessContext(SYSTEM_CTX, () =>
      recordMonitorEvaluation({
        monitor: monitorArg(monitorId),
        deviceId: f.deviceA,
        orgId: f.orgA,
        observation: 'breach',
      }),
    );

    await withDbAccessContext(SYSTEM_CTX, async () => {
      // monitor_device_state.current_episode_id FKs the episode with ON DELETE
      // SET NULL, so the device cascade can remove both in either order.
      await db.delete(devices).where(eq(devices.id, f.deviceA));
    });

    expect(await openEpisodesFor(monitorId, f.deviceA)).toHaveLength(0);
    expect(await stateFor(monitorId, f.deviceA)).toBeUndefined();
  });

  it('deleting the monitor definition cascades both tables', async () => {
    const f = await fixture();
    const monitorId = await seedMonitor({ orgId: f.orgA });

    await withDbAccessContext(SYSTEM_CTX, () =>
      recordMonitorEvaluation({
        monitor: monitorArg(monitorId),
        deviceId: f.deviceA,
        orgId: f.orgA,
        observation: 'breach',
      }),
    );

    await withDbAccessContext(SYSTEM_CTX, () =>
      db.delete(monitorDefinitions).where(eq(monitorDefinitions.id, monitorId)),
    );

    expect(await openEpisodesFor(monitorId, f.deviceA)).toHaveLength(0);
    expect(await stateFor(monitorId, f.deviceA)).toBeUndefined();
  });
});
