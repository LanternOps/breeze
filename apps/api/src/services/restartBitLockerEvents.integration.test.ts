import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, withDbTransaction, type DbAccessContext } from '../db';
import { createOrganization, createPartner } from '../__tests__/integration/db-utils';
import { getTestDb } from '../__tests__/integration/setup';
import { requestLikeFromSnapshot } from './auditEvents';
import {
  ingestRestartBitLockerEvent,
  parseRestartBitLockerEvent,
  recordRestartBitLockerEvents,
  type RestartBitLockerIngestContext,
} from './restartBitLockerEvents';

// #13202 review: a hold that fails with a real SQL error (the statement aborts
// the transaction it runs in). Off by default: the real hold runs.
const holdFault = vi.hoisted(() => ({ on: false }));
vi.mock('./patchRestartHold', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./patchRestartHold')>();
  return {
    ...actual,
    holdPatchRestartForFailedSuspend: async (...args: Parameters<typeof actual.holdPatchRestartForFailedSuspend>) => {
      if (!holdFault.on) return actual.holdPatchRestartForFailedSuspend(...args);
      const { db } = await import('../db');
      await db.execute(sql`select 1 / 0`);
      throw new Error('the failing statement should have thrown');
    },
  };
});

type Fixture = { orgId: string; deviceId: string };

/** The heartbeat's context: organization scope, no user. */
function agentContext(orgId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    userId: null,
  };
}

async function createFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [device] = await getTestDb().execute(sql`
    WITH site AS (
      INSERT INTO sites (org_id, name) VALUES (${org.id}, ${`BitLocker ${randomUUID()}`}) RETURNING id
    )
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    SELECT ${org.id}, id, ${`agent-${randomUUID()}`}, ${`host-${randomUUID()}`}, 'windows', '11', 'amd64', '0.140.0'
    FROM site RETURNING id
  `) as unknown as Array<{ id: string }>;
  return { orgId: org.id, deviceId: device!.id };
}

function ctxFor(f: Fixture): RestartBitLockerIngestContext {
  return { deviceId: f.deviceId, orgId: f.orgId, agentId: `agent-${f.deviceId}`, c: requestLikeFromSnapshot({}) };
}

const hex = () => randomUUID().replaceAll('-', '');

function event(overrides: Record<string, unknown> = {}) {
  return { id: hex(), operation: hex(), outcome: 'suspended', atUnixMs: Date.now(), source: 'reboot', owner: randomUUID(), ...overrides };
}

/** Each event in its own transaction, as the heartbeat does it. */
async function ingestAll(f: Fixture, raws: unknown[], ctx = ctxFor(f), access = agentContext(f.orgId)) {
  const acked: string[] = [];
  const failures: unknown[] = [];
  await withDbAccessContext(access, async () => {
    for (const raw of raws) {
      try {
        const { ack } = await withDbTransaction(() => ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent(raw)));
        if (ack) acked.push(ack);
      } catch (err) {
        failures.push(err);
      }
    }
  });
  return { acked, failures };
}

async function receipts(deviceId: string) {
  return await getTestDb().execute(sql`
    SELECT event_id, outcome, rejected_reason FROM restart_bitlocker_event_receipts
    WHERE device_id = ${deviceId} ORDER BY received_at, event_id
  `) as unknown as Array<{ event_id: string; outcome: string; rejected_reason: string | null }>;
}

async function audits(deviceId: string) {
  return await getTestDb().execute(sql`
    SELECT action, actor_type, result, details FROM audit_logs
    WHERE resource_id = ${deviceId} AND action LIKE 'device.reboot.bitlocker_%' ORDER BY timestamp
  `) as unknown as Array<{ action: string; actor_type: string; result: string; details: Record<string, unknown> }>;
}

describe('restartBitLockerEvents (real Postgres)', () => {
  it('writes a receipt and an audit row, and acknowledges the event', async () => {
    const f = await createFixture();
    const ev = event();
    const { acked, failures } = await ingestAll(f, [ev]);
    expect(failures).toEqual([]);
    expect(acked).toEqual([ev.id]);
    expect(await receipts(f.deviceId)).toEqual([{ event_id: ev.id, outcome: 'suspended', rejected_reason: null }]);
    const rows = await audits(f.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'device.reboot.bitlocker_suspended', actor_type: 'agent', result: 'success' });
    expect(rows[0]!.details).toMatchObject({ outcome: 'suspended', eventId: ev.id, source: 'reboot', commandId: ev.owner });
  });

  it('acknowledges a resent event again without a second audit row', async () => {
    const f = await createFixture();
    const ev = event({ outcome: 'resumed_after_restart' });
    await ingestAll(f, [ev]);
    const again = await ingestAll(f, [ev]);
    expect(again.acked).toEqual([ev.id]);
    expect(await receipts(f.deviceId)).toHaveLength(1);
    expect(await audits(f.deviceId)).toHaveLength(1);
  });

  it('acknowledges a malformed event with a rejection receipt and no audit row', async () => {
    const f = await createFixture();
    const bad = event({ outcome: 'NOT valid' });
    const { acked } = await ingestAll(f, [bad]);
    expect(acked).toEqual([bad.id]);
    const [r] = await receipts(f.deviceId);
    expect(r).toMatchObject({ event_id: bad.id, outcome: 'rejected' });
    expect(r!.rejected_reason).toMatch(/^invalid /);
    expect(await audits(f.deviceId)).toHaveLength(0);
  });

  it('acknowledges nothing for an unreadable event', async () => {
    const f = await createFixture();
    const { acked } = await ingestAll(f, [{ outcome: 'suspended' }, 'junk']);
    expect(acked).toEqual([]);
    expect(await receipts(f.deviceId)).toHaveLength(0);
  });

  it('records a failure with its error text', async () => {
    const f = await createFixture();
    await ingestAll(f, [event({ outcome: 'failed', error: 'BitLocker could not be suspended: access denied' })]);
    const [row] = await audits(f.deviceId);
    expect(row).toMatchObject({ action: 'device.reboot.bitlocker_suspend_failed', result: 'failure' });
  });

  it('keeps the good events when one in the same heartbeat fails', async () => {
    const own = await createFixture();
    const other = await createFixture();
    const first = event();
    const third = event({ outcome: 'resumed_by_windows' });
    // The middle event names a device of another organization: RLS refuses it
    // inside its own transaction; the first and third are still recorded.
    const raws = [first, event(), third];
    const acked: string[] = [];
    const failures: unknown[] = [];
    await withDbAccessContext(agentContext(own.orgId), async () => {
      for (const [i, raw] of raws.entries()) {
        const ctx = i === 1 ? { ...ctxFor(own), deviceId: other.deviceId, orgId: other.orgId } : ctxFor(own);
        try {
          const { ack } = await withDbTransaction(() => ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent(raw)));
          if (ack) acked.push(ack);
        } catch (err) {
          failures.push(err);
        }
      }
    });
    expect(failures).toHaveLength(1);
    expect(acked).toEqual([first.id, third.id]);
    expect((await receipts(own.deviceId)).map((r) => r.event_id).sort()).toEqual([first.id, third.id].sort());
    expect(await receipts(other.deviceId)).toHaveLength(0);
    expect(await audits(own.deviceId)).toHaveLength(2);
  });

  it('records a batch through the heartbeat entry point and acknowledges after commit', async () => {
    const f = await createFixture();
    const a = event();
    const b = event({ outcome: 'resumed_after_restart' });
    const acked = await recordRestartBitLockerEvents(agentContext(f.orgId), ctxFor(f), [a, b]);
    expect(acked).toEqual([a.id, b.id]);
    expect(await receipts(f.deviceId)).toHaveLength(2);
  });

  // #13259-style review finding: the device FK is DEFERRABLE INITIALLY DEFERRED
  // (device-move restamp). Checked at commit, one bad event would roll back the
  // whole batch. The entry point makes it immediate, so it fails on its own.
  it('fails only the event whose device link is broken, and keeps the rest', async () => {
    const f = await createFixture();
    const good = event();
    const orphan = event();
    const alsoGood = event({ outcome: 'resumed_by_windows' });
    const acked: string[] = [];
    // Same organization (RLS passes) but a device id that does not exist:
    // only the composite FK can refuse it.
    const missingDevice = { ...ctxFor(f), deviceId: randomUUID() };
    for (const [raw, ctx] of [[good, ctxFor(f)], [orphan, missingDevice], [alsoGood, ctxFor(f)]] as const) {
      acked.push(...await recordRestartBitLockerEvents(agentContext(f.orgId), ctx, [raw]));
    }
    expect(acked).toEqual([good.id, alsoGood.id]);
    expect((await receipts(f.deviceId)).map((r) => r.event_id).sort()).toEqual([good.id, alsoGood.id].sort());
  });

  // #14163 review: a direct fixture instead of a context whose device id
  // changed per read. The context names another organization's existing device
  // with the own organization's id: RLS passes (the row's org_id is the own
  // org), so only the composite device FK can refuse it.
  //
  // The heartbeat passes one context per beat, so every event of a beat has
  // the same device link and a real beat cannot have one broken event among
  // good ones; per-event FK isolation inside one beat cannot be shown without
  // that getter. The entry point keeps the FK IMMEDIATE as defence in depth
  // (see recordRestartBitLockerEvents); the next test pins that line.
  it('acknowledges and persists nothing for a beat whose device link is broken', async () => {
    const own = await createFixture();
    const other = await createFixture();
    const raws = [event(), event({ outcome: 'resumed_by_windows' })];
    const ctx: RestartBitLockerIngestContext = { ...ctxFor(own), deviceId: other.deviceId };
    await expect(recordRestartBitLockerEvents(agentContext(own.orgId), ctx, raws)).resolves.toEqual([]);
    expect(await receipts(other.deviceId)).toHaveLength(0);
    expect(await receipts(own.deviceId)).toHaveLength(0);
    expect(await audits(other.deviceId)).toHaveLength(0);
    const [count] = await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM restart_bitlocker_event_receipts WHERE org_id = ${own.orgId}
    `) as unknown as Array<{ n: number }>;
    expect(count?.n).toBe(0);
  });

  // #13202 review: pins the `SET CONSTRAINTS ... IMMEDIATE` line. Without it
  // the deferred FK is checked at the beat's COMMIT: every event "succeeds",
  // the commit fails, and the beat is lost as one (the outer catch). With it,
  // each event fails inside its own savepoint (the inner catch) and the beat's
  // transaction commits. The acknowledgements are the same either way (none),
  // so the test tells the two apart by which catch saw the error.
  it('a broken device link fails each event in its own savepoint, not the beat at commit', async () => {
    const own = await createFixture();
    const other = await createFixture();
    const raws = [event(), event({ outcome: 'resumed_by_windows' })];
    const ctx: RestartBitLockerIngestContext = { ...ctxFor(own), deviceId: other.deviceId };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(recordRestartBitLockerEvents(agentContext(own.orgId), ctx, raws)).resolves.toEqual([]);
      const logged = error.mock.calls.map((args) => String(args[0]));
      expect(logged.filter((m) => m.includes('] event not recorded'))).toHaveLength(2);
      expect(logged.filter((m) => m.includes('] events not recorded'))).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  // #13202 review: the hold runs in its own savepoint with the catch outside
  // it. A hold that fails with a SQL error must not roll back the event's
  // receipt and audit row, or the agent would resend the event forever.
  it('keeps the receipt and the audit row and acknowledges when the patch hold fails', async () => {
    const f = await createFixture();
    const failed = event({ outcome: 'failed', error: 'access denied' });
    const after = event({ outcome: 'resumed_no_restart' });
    holdFault.on = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(recordRestartBitLockerEvents(agentContext(f.orgId), ctxFor(f), [failed, after]))
        .resolves.toEqual([failed.id, after.id]);
    } finally {
      holdFault.on = false;
      error.mockRestore();
    }
    expect((await receipts(f.deviceId)).map((r) => r.event_id).sort()).toEqual([failed.id, after.id].sort());
    expect((await audits(f.deviceId)).map((r) => r.action).sort())
      .toEqual(['device.reboot.bitlocker_resumed', 'device.reboot.bitlocker_suspend_failed']);
  });

  it('refuses a receipt for another organization\'s device (RLS)', async () => {
    const own = await createFixture();
    const other = await createFixture();
    const { failures } = await ingestAll(own, [event()], { ...ctxFor(own), deviceId: other.deviceId, orgId: other.orgId });
    expect(failures).toHaveLength(1);
    expect(await receipts(other.deviceId)).toHaveLength(0);
  });
});
