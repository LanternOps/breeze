import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, withDbTransaction, type DbAccessContext } from '../db';
import { createOrganization, createPartner } from '../__tests__/integration/db-utils';
import { getTestDb } from '../__tests__/integration/setup';
import { requestLikeFromSnapshot } from './auditEvents';
import {
  ingestRestartBitLockerEvent,
  parseRestartBitLockerEvent,
  type RestartBitLockerIngestContext,
} from './restartBitLockerEvents';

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

  it('refuses a receipt for another organization\'s device (RLS)', async () => {
    const own = await createFixture();
    const other = await createFixture();
    const { failures } = await ingestAll(own, [event()], { ...ctxFor(own), deviceId: other.deviceId, orgId: other.orgId });
    expect(failures).toHaveLength(1);
    expect(await receipts(other.deviceId)).toHaveLength(0);
  });
});
