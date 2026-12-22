/**
 * #13040 — a device move never fails on, and never re-stamps, a row of the
 * unattended-action ledger (`ai_unattended_exposure`), on a live database with
 * every constraint enforced (no deferred foreign key, no disabled trigger).
 *
 * The rule: a ledger row records what an agent did for the org that owned the
 * device at the time. It stays with that org (and that org's partner) when the
 * device moves, within a partner or across partners. Before #13040 the
 * database's generic device-move loop (`breeze_cascade_device_org_id()` over
 * `breeze_device_child_orgid_tables()`) re-stamped the row's `org_id` alone, so
 * a cross-partner move failed on the NOT DEFERRABLE
 * `ai_unattended_exposure_org_partner_fk`, and a same-partner move carried the
 * old org's unattended actions into the new org's blast-cap count.
 *
 * Lives under `src/__tests__/integration/` (the integration runner's include;
 * `./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents } from '../../db/schema';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { executeOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

interface Org {
  id: string;
  partnerId: string;
  siteId: string;
}

interface World {
  source: Org;
  samePartner: Org;
  otherPartner: Org;
  userId: string;
  agentId: string;
  runId: string;
  deviceId: string;
}

async function newOrg(partnerId: string): Promise<Org> {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  return { id: org.id, partnerId, siteId: site.id };
}

async function newDevice(org: Org): Promise<string> {
  const [device] = (await getTestDb().execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${org.id}, ${org.siteId}, ${`agent-${randomUUID()}`}, ${`ledger-move-${randomUUID().slice(0, 8)}`},
            'windows', '1', 'amd64', '2.0.0')
    RETURNING id
  `)) as unknown as Array<{ id: string }>;
  return device!.id;
}

/**
 * A device, an agent and its run in `source`; a second org under the same
 * partner and a third under another partner.
 */
async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const otherPartnerRow = await createPartner();
  const source = await newOrg(partner.id);
  const samePartner = await newOrg(partner.id);
  const otherPartner = await newOrg(otherPartnerRow.id);
  const user = await createUser({ partnerId: partner.id, orgId: source.id, email: `ledger-move-${randomUUID()}@example.com` });
  const deviceId = await newDevice(source);
  const { agentId, runId } = await withSystemDbAccessContext(async () => {
    const [agent] = await db
      .insert(aiAgents)
      .values({ orgId: source.id, partnerId: null, kind: 'triage', name: 'Ledger move', createdBy: user.id })
      .returning({ id: aiAgents.id });
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: agent!.id,
        orgId: source.id,
        triggerKind: 'alert',
        dedupeKey: `ledger-move-${randomUUID()}`,
        modeAtStart: 'act',
        policySnapshot: { schemaVersion: 1, effective: {} } as never,
      })
      .returning({ id: aiAgentRuns.id });
    return { agentId: agent!.id, runId: run!.id };
  });
  return { source, samePartner, otherPartner, userId: user.id, agentId, runId, deviceId };
}

/** One ledger row for the device, in its source org, as the act lane writes it. */
async function reserve(w: World): Promise<string> {
  const [row] = (await withSystemDbAccessContext(() => db.execute(sql`
    INSERT INTO ai_unattended_exposure (org_id, partner_id, agent_id, run_id, device_id, intent_id, source, reserved_at)
    VALUES (${w.source.id}, ${w.source.partnerId}, ${w.agentId}, ${w.runId}, ${w.deviceId}, NULL, 'act',
            now() - interval '1 hour')
    RETURNING id`))) as unknown as Array<{ id: string }>;
  return row!.id;
}

/** Every column of the ledger row, as text, so an unchanged row compares equal. */
async function ledgerRow(id: string): Promise<Record<string, string | null> | undefined> {
  const [r] = (await getTestDb().execute(sql`
    SELECT id::text, org_id::text, partner_id::text, agent_id::text, run_id::text, device_id::text,
           intent_id::text, source, reserved_at::text
      FROM ai_unattended_exposure WHERE id = ${id}`)) as unknown as Array<Record<string, string | null>>;
  return r;
}

async function deviceOrg(deviceId: string): Promise<string> {
  const [r] = (await getTestDb().execute(sql`SELECT org_id::text AS v FROM devices WHERE id = ${deviceId}`)) as unknown as Array<{ v: string }>;
  return r!.v;
}

async function ledgerRowsIn(orgId: string): Promise<number> {
  const [r] = (await getTestDb().execute(sql`
    SELECT count(*)::int AS v FROM ai_unattended_exposure WHERE org_id = ${orgId}`)) as unknown as Array<{ v: number }>;
  return r!.v;
}

/** Moves the device through the real move transaction (the route's body), in system scope. */
async function moveDevice(w: World, to: Org): Promise<void> {
  await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId: w.deviceId,
    sourceOrgId: w.source.id,
    targetOrgId: to.id,
    targetSiteId: to.siteId,
    targetOrgName: 'Target',
    deviceLinkGroupId: null,
    acceptCurrencyMismatch: false,
    actor: { userId: w.userId, allowedSiteIds: undefined },
    stepUp: null,
    via: 'generic_move',
  })));
}

beforeEach(() => {
  vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('device move with an unattended-action ledger row', () => {
  it('a move to an org under ANOTHER partner commits, and the ledger row is unchanged', async () => {
    const w = await seedWorld();
    const ledgerId = await reserve(w);
    const before = await ledgerRow(ledgerId);
    expect(before?.org_id).toBe(w.source.id);

    await moveDevice(w, w.otherPartner);

    expect(await deviceOrg(w.deviceId)).toBe(w.otherPartner.id);
    expect(await ledgerRow(ledgerId)).toEqual(before);
    expect(await ledgerRowsIn(w.otherPartner.id)).toBe(0);
  });

  it('a raw devices.org_id update to another partner\'s org (no route code) commits, and the ledger row is unchanged', async () => {
    const w = await seedWorld();
    const ledgerId = await reserve(w);
    const before = await ledgerRow(ledgerId);

    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE devices SET org_id = ${w.otherPartner.id}, site_id = ${w.otherPartner.siteId} WHERE id = ${w.deviceId}`));

    expect(await deviceOrg(w.deviceId)).toBe(w.otherPartner.id);
    expect(await ledgerRow(ledgerId)).toEqual(before);
  });

  it('a move within the partner commits, and the ledger row stays with the source org (it does not follow the device)', async () => {
    const w = await seedWorld();
    const ledgerId = await reserve(w);
    const before = await ledgerRow(ledgerId);

    await moveDevice(w, w.samePartner);

    expect(await deviceOrg(w.deviceId)).toBe(w.samePartner.id);
    expect(await ledgerRow(ledgerId)).toEqual(before);
    // The destination org's blast-cap count does not inherit the source org's unattended actions.
    expect(await ledgerRowsIn(w.samePartner.id)).toBe(0);
    expect(await ledgerRowsIn(w.source.id)).toBe(1);
  });

  it('a device with no ledger row moves across partners as before', async () => {
    const w = await seedWorld();

    await moveDevice(w, w.otherPartner);

    expect(await deviceOrg(w.deviceId)).toBe(w.otherPartner.id);
    expect(await ledgerRowsIn(w.otherPartner.id)).toBe(0);
    expect(await ledgerRowsIn(w.source.id)).toBe(0);
  });

  it('the generic restamp list no longer names ai_unattended_exposure', async () => {
    const rows = await getTestDb().execute<{ t: string }>(sql`SELECT public.breeze_device_child_orgid_tables() AS t`);
    expect(rows.map((r) => r.t)).not.toContain('ai_unattended_exposure');
  });
});

describe('org merge with an unattended-action ledger row', () => {
  it('the merge commits, the ledger row stays with the loser org (orgMergeRegistry leave-for-erasure), and erasing the loser deletes it', async () => {
    const w = await seedWorld();
    const ledgerId = await reserve(w);
    const before = await ledgerRow(ledgerId);

    await executeOrgMerge({
      loserOrgId: w.source.id,
      survivorOrgId: w.samePartner.id,
      partnerId: w.source.partnerId,
      performedBy: w.userId,
      performedByEmail: 'merge@ledger-move.test',
    });

    expect(await deviceOrg(w.deviceId)).toBe(w.samePartner.id);
    expect(await ledgerRow(ledgerId)).toEqual(before);
    expect(await ledgerRowsIn(w.samePartner.id)).toBe(0);

    await cascadeDeleteOrg(w.source.id, w.userId, 'erase@ledger-move.test');
    expect(await ledgerRow(ledgerId)).toBeUndefined();
    expect(await deviceOrg(w.deviceId)).toBe(w.samePartner.id);
  });
});
