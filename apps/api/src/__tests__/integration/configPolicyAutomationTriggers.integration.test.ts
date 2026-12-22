/**
 * Live-Postgres proof for 2027-02-17-121000-config-policy-automation-triggers.sql
 * (#13837): a config-policy automation item stores a trigger list with stable
 * keys, one trigger per item in this release.
 *
 * setup.ts has already applied the migration to an empty database, so its
 * backfill never met a row there. Each backfill case seeds automation rows
 * with no trigger rows (as every item had before this migration), then, in
 * one transaction that is rolled back at the end, replays the data section
 * (between the `@data-section-start` and `@data-section-end` markers) as a
 * dedicated NOSUPERUSER NOBYPASSRLS role with only the privileges that section
 * needs, so FORCE RLS applies and a missing system-scope election would match
 * zero rows here as it would in production. The DDL and functions above the
 * data section are replayed whole through `replayMigration`, which restores
 * any later redefinition.
 *
 * Run (through the worktree's integration mutex):
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/configPolicyAutomationTriggers.integration.test.ts
 */
import './setup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { scanScheduledAutomations } from '../../services/featureConfigResolver';
import { listFeatureLinks, updateFeatureLink } from '../../services/configurationPolicy';
import { createOrganization, createPartner } from './db-utils';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

const MIGRATION = '2027-02-17-121000-config-policy-automation-triggers.sql';
const MIGRATION_FILE = join(__dirname, '../../../migrations', MIGRATION);
const DATA_START = '-- @data-section-start';
const DATA_END = '-- @data-section-end';
const MIGRATOR = 'breeze_test_cp_automation_triggers_migrator';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLLBACK = 'automation-triggers-test-rollback';

const runDb = it.runIf(!!process.env.DATABASE_URL);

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

function dataSection(): string {
  const text = readFileSync(MIGRATION_FILE, 'utf8');
  const start = text.indexOf(DATA_START);
  const end = text.indexOf(DATA_END);
  if (start === -1 || end === -1 || end < start) throw new Error('migration lost its data-section markers');
  return text.slice(start, end);
}

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR}') THEN
          CREATE ROLE ${MIGRATOR} NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$;
    `);
    // What the data section reads and writes (the partner-export triggers on
    // the written tables update partners / organizations).
    await admin.unsafe(`
      GRANT USAGE ON SCHEMA public TO ${MIGRATOR};
      GRANT SELECT ON public.config_policy_automations, public.configuration_policies TO ${MIGRATOR};
      GRANT SELECT, UPDATE ON public.config_policy_feature_links, public.partners, public.organizations TO ${MIGRATOR};
      GRANT SELECT, INSERT ON public.config_policy_automation_triggers TO ${MIGRATOR};
      GRANT EXECUTE ON FUNCTION public.breeze_partner_export_lock_partners_exclusive(uuid[]) TO ${MIGRATOR};
      GRANT EXECUTE ON FUNCTION public.breeze_partner_export_lock_orgs_under_exclusive_partners(uuid[], uuid[]) TO ${MIGRATOR};
      GRANT EXECUTE ON FUNCTION public.breeze_config_policy_automation_triggers_json(uuid, uuid, text, text, text, text) TO ${MIGRATOR};
    `);
  } finally {
    await admin.end();
  }
});

afterAll(async () => {
  if (!process.env.DATABASE_URL) return;
  const admin = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR}') THEN
          EXECUTE 'DROP OWNED BY ${MIGRATOR}';
          EXECUTE 'DROP ROLE ${MIGRATOR}';
        END IF;
      END $$;
    `);
  } finally {
    await admin.end();
  }
});

type Counts = { inserted?: number; mirrored?: number; unmatched?: number };

function parseNotices(notices: string[]): Counts {
  const out: Counts = {};
  for (const n of notices) {
    const match = /^config_policy_automation_triggers (\w+)=(\d+)$/.exec(n);
    if (match?.[1] === 'triggers_inserted') out.inserted = Number(match[2]);
    if (match?.[1] === 'links_mirrored') out.mirrored = Number(match[2]);
    if (match?.[1] === 'mirror_items_unmatched') out.unmatched = Number(match[2]);
  }
  return out;
}

type Item = Record<string, unknown>;
type RowSeed = {
  name: string;
  triggerType: string;
  cronExpression?: string | null;
  timezone?: string | null;
  eventType?: string | null;
  retired?: boolean;
  sortOrder?: number;
};

async function seedPolicy(owner: { orgId?: string; partnerId?: string }) {
  const [policy] = await getTestDb()
    .insert(configurationPolicies)
    .values({ orgId: owner.orgId ?? null, partnerId: owner.partnerId ?? null, name: `policy ${Math.random()}` })
    .returning({ id: configurationPolicies.id });
  return policy!.id;
}

/**
 * An automation link with rows as an older release stored them (no trigger
 * rows). `mirror(keys)` builds the link's JSON mirror from the rows' item keys,
 * in row order.
 */
async function seedAutomationLink(
  owner: { orgId?: string; partnerId?: string },
  rows: RowSeed[],
  mirror: ((keys: string[]) => unknown) | null,
) {
  const db = getTestDb();
  const policyId = await seedPolicy(owner);
  const [link] = await db
    .insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policyId, featureType: 'automation', inlineSettings: null })
    .returning({ id: configPolicyFeatureLinks.id });
  const inserted = rows.length === 0 ? [] : await db.insert(configPolicyAutomations).values(rows.map((row, index) => ({
    featureLinkId: link!.id,
    name: row.name,
    triggerType: row.triggerType,
    cronExpression: row.cronExpression ?? null,
    timezone: row.timezone === undefined ? 'UTC' : row.timezone,
    eventType: row.eventType ?? null,
    actions: [],
    sortOrder: row.sortOrder ?? index,
    ...(row.retired ? { retiredAt: new Date(), retiredReason: 'converted' } : {}),
  }))).returning({ id: configPolicyAutomations.id, itemKey: configPolicyAutomations.itemKey, name: configPolicyAutomations.name });
  const keys = rows.map((row) => inserted.find((r) => r.name === row.name)!.itemKey);
  if (mirror) {
    await db.update(configPolicyFeatureLinks).set({ inlineSettings: mirror(keys) }).where(eq(configPolicyFeatureLinks.id, link!.id));
  }
  return { policyId, linkId: link!.id, keys, ids: rows.map((row) => inserted.find((r) => r.name === row.name)!.id) };
}

type TriggerRow = { automation: string; key: string; kind: string; cron: string | null; timezone: string | null; eventType: string | null };
type Snapshot = { triggers: TriggerRow[]; mirrors: Map<string, Item[] | null> };

async function snapshot(tx: postgres.TransactionSql, linkIds: string[]): Promise<Snapshot> {
  const triggers = await tx.unsafe<TriggerRow[]>(
    `SELECT automation_id::text AS automation, trigger_key::text AS key, kind, cron_expression AS cron,
            timezone, event_type AS "eventType"
       FROM config_policy_automation_triggers WHERE feature_link_id = ANY($1::uuid[])
      ORDER BY automation_id, sort_order`,
    [linkIds],
  );
  const links = await tx.unsafe<{ id: string; inline: { items?: Item[] } | null }[]>(
    `SELECT id, inline_settings AS inline FROM config_policy_feature_links WHERE id = ANY($1::uuid[])`,
    [linkIds],
  );
  return {
    triggers: [...triggers],
    mirrors: new Map(links.map((l) => [l.id, Array.isArray(l.inline?.items) ? l.inline!.items! : null])),
  };
}

/** Replays the data section `times` times as the migrator role, hands each run's counts and state to `check`, rolls back. */
async function replayBackfill(
  linkIds: string[],
  times: number,
  check: (runs: Array<{ counts: Counts; state: Snapshot }>) => void,
) {
  const data = dataSection();
  const notices: string[] = [];
  const client = postgres(process.env.DATABASE_URL!, {
    max: 1,
    onnotice: (notice) => notices.push(String(notice.message ?? '')),
  });
  try {
    await client.begin(async (tx) => {
      const runs: Array<{ counts: Counts; state: Snapshot }> = [];
      for (let i = 0; i < times; i += 1) {
        notices.length = 0;
        await tx.unsafe(`SELECT set_config('breeze.scope', 'none', true)`);
        await tx.unsafe(`SET LOCAL ROLE ${MIGRATOR}`);
        const [role] = await tx.unsafe<{ rolsuper: boolean; rolbypassrls: boolean }[]>(
          'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
        );
        expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
        await tx.unsafe(data);
        await tx.unsafe('RESET ROLE');
        runs.push({ counts: parseNotices([...notices]), state: await snapshot(tx, linkIds) });
      }
      check(runs);
      throw new Error(ROLLBACK);
    });
  } catch (err) {
    if (!(err instanceof Error && err.message === ROLLBACK)) throw err;
  } finally {
    await client.end();
  }
}

describe('2027-02-17-121000 config-policy automation triggers (#13837)', () => {
  runDb('the backfill creates one trigger row per schedule and event automation and none for manual, with keys mirrored in the link settings', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const foreignKey = '0b9a1a3e-4f2e-4c39-9d0e-6a1f1d9f0c11';
    const authored = [{ id: '5d2c4f0e-8a51-4c1e-9b7a-0f6e2d3c4b5a', kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC' }];

    const org = await seedAutomationLink({ orgId: O1 }, [
      { name: 'Nightly', triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/New_York' },
      { name: 'Online', triggerType: 'event', eventType: 'device.online', cronExpression: '0 */6 * * *' },
      { name: 'Manual', triggerType: 'manual' },
      { name: 'Converted', triggerType: 'schedule', cronExpression: '0 3 * * *', retired: true },
      { name: 'Authored', triggerType: 'schedule', cronExpression: '0 1 * * *' },
    ], (keys) => ({
      items: [
        { name: 'Nightly', itemKey: keys[0] },
        { name: 'Online', itemKey: keys[1] },
        { name: 'Manual', itemKey: keys[2] },
        // Already carries a list: left exactly as it is.
        { name: 'Authored', itemKey: keys[4], triggers: authored },
        // Names no live row: left alone and counted.
        { name: 'Stray', itemKey: foreignKey },
        // A key that is not a uuid: left alone and counted, never cast.
        { name: 'Hand-written', itemKey: 'not-a-uuid' },
      ],
    }));
    // Partner-wide, with an empty stored timezone (the worker reads it as UTC).
    const partnerWide = await seedAutomationLink({ partnerId: P }, [
      { name: 'Fleet', triggerType: 'schedule', cronExpression: '30 4 * * 1', timezone: '' },
    ], (keys) => ({ items: [{ name: 'Fleet', itemKey: keys[0] }] }));
    // No mirror at all: rows only.
    const rowsOnly = await seedAutomationLink({ orgId: O1 }, [
      { name: 'Offline', triggerType: 'event', eventType: 'device.offline' },
    ], null);
    const linkIds = [org.linkId, partnerWide.linkId, rowsOnly.linkId];

    await replayBackfill(linkIds, 1, ([run]) => {
      const { counts, state } = run!;
      // Nightly, Online, Authored, Fleet, Offline: five schedule/event live rows.
      expect(counts).toEqual({ inserted: 5, mirrored: 2, unmatched: 2 });

      const byAutomation = new Map(state.triggers.map((t) => [t.automation, t]));
      expect(state.triggers).toHaveLength(5);
      for (const t of state.triggers) expect(t.key).toMatch(UUID);
      expect(new Set(state.triggers.map((t) => t.key)).size).toBe(5);
      expect(byAutomation.get(org.ids[0]!)).toMatchObject({ kind: 'schedule', cron: '0 2 * * *', timezone: 'America/New_York', eventType: null });
      // An event row's stale cron is not copied.
      expect(byAutomation.get(org.ids[1]!)).toMatchObject({ kind: 'event', cron: null, timezone: null, eventType: 'device.online' });
      expect(byAutomation.has(org.ids[2]!)).toBe(false); // manual
      expect(byAutomation.has(org.ids[3]!)).toBe(false); // retired
      expect(byAutomation.get(partnerWide.ids[0]!)).toMatchObject({ kind: 'schedule', cron: '30 4 * * 1', timezone: 'UTC' });
      expect(byAutomation.get(rowsOnly.ids[0]!)).toMatchObject({ kind: 'event', eventType: 'device.offline' });

      expect(state.mirrors.get(org.linkId)).toEqual([
        { name: 'Nightly', itemKey: org.keys[0], triggers: [{ id: byAutomation.get(org.ids[0]!)!.key, kind: 'schedule', cron: '0 2 * * *', timezone: 'America/New_York' }] },
        { name: 'Online', itemKey: org.keys[1], triggers: [{ id: byAutomation.get(org.ids[1]!)!.key, kind: 'event', eventType: 'device.online' }] },
        { name: 'Manual', itemKey: org.keys[2], triggers: [] },
        { name: 'Authored', itemKey: org.keys[4], triggers: authored },
        { name: 'Stray', itemKey: foreignKey },
        { name: 'Hand-written', itemKey: 'not-a-uuid' },
      ]);
      expect(state.mirrors.get(partnerWide.linkId)).toEqual([
        { name: 'Fleet', itemKey: partnerWide.keys[0], triggers: [{ id: byAutomation.get(partnerWide.ids[0]!)!.key, kind: 'schedule', cron: '30 4 * * 1', timezone: 'UTC' }] },
      ]);
      expect(state.mirrors.get(rowsOnly.linkId)).toBeNull();
    });
  });

  runDb('re-running the migration is a no-op', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const org = await seedAutomationLink({ orgId: O1 }, [
      { name: 'Nightly', triggerType: 'schedule', cronExpression: '0 2 * * *' },
      { name: 'Manual', triggerType: 'manual' },
    ], (keys) => ({ items: [{ name: 'Nightly', itemKey: keys[0] }, { name: 'Manual', itemKey: keys[1] }] }));
    const partnerWide = await seedAutomationLink({ partnerId: P }, [
      { name: 'Online', triggerType: 'event', eventType: 'device.online' },
    ], (keys) => ({ items: [{ name: 'Online', itemKey: keys[0] }] }));

    await replayBackfill([org.linkId, partnerWide.linkId], 2, ([first, second]) => {
      expect(first!.counts).toEqual({ inserted: 2, mirrored: 2, unmatched: 0 });
      expect(second!.counts).toEqual({ inserted: 0, mirrored: 0, unmatched: 0 });
      expect(second!.state).toEqual(first!.state);
    });

    // The whole file, DDL included, applies twice over a migrated database.
    await expect(replayMigration(MIGRATION)).resolves.toBeUndefined();
    await expect(replayMigration(MIGRATION)).resolves.toBeUndefined();
    const db = getTestDb();
    const triggers = await db.select().from(configPolicyAutomationTriggers)
      .where(inArray(configPolicyAutomationTriggers.featureLinkId, [org.linkId, partnerWide.linkId]));
    expect(triggers).toHaveLength(2);
    const [column] = await db.execute(sql`
      SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'config_policy_automations' AND column_name = 'quiet_period_minutes'`,
    ) as unknown as Array<{ is_nullable: string; column_default: string | null }>;
    expect(column).toEqual({ is_nullable: 'NO', column_default: '60' });
    const [rls] = await db.execute(sql`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class
       WHERE oid = 'public.config_policy_automation_triggers'::regclass`,
    ) as unknown as Array<{ enabled: boolean; forced: boolean }>;
    expect(rls).toEqual({ enabled: true, forced: true });
  });

  runDb('an org user cannot read another org\'s trigger rows; a partner-wide policy\'s rows are readable by its partner\'s orgs (SELECT branch)', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const O2 = (await createOrganization({ partnerId: P }))!.id;
    const Q = (await createPartner())!.id;
    const OQ = (await createOrganization({ partnerId: Q }))!.id;

    const own = await seedAutomationLink({ orgId: O1 }, [{ name: 'Own', triggerType: 'schedule', cronExpression: '0 2 * * *' }], null);
    const sibling = await seedAutomationLink({ orgId: O2 }, [{ name: 'Sibling', triggerType: 'schedule', cronExpression: '0 2 * * *' }], null);
    const fleet = await seedAutomationLink({ partnerId: P }, [{ name: 'Fleet', triggerType: 'event', eventType: 'device.online' }], null);
    const foreignFleet = await seedAutomationLink({ partnerId: Q }, [{ name: 'Foreign', triggerType: 'event', eventType: 'device.online' }], null);
    const seeded = [own, sibling, fleet, foreignFleet];
    await withDbAccessContext(SYSTEM_CTX, async () => {
      for (const link of seeded) {
        await getTestDb().insert(configPolicyAutomationTriggers).values({
          automationId: link.ids[0]!,
          featureLinkId: link.linkId,
          triggerKey: crypto.randomUUID(),
          kind: 'schedule',
          cronExpression: '0 2 * * *',
          timezone: 'UTC',
        });
      }
    });

    const visibleTo = (ctx: DbAccessContext) => withDbAccessContext(ctx, async () => {
      const { db } = await import('../../db');
      const rows = await db.select({ linkId: configPolicyAutomationTriggers.featureLinkId }).from(configPolicyAutomationTriggers);
      return new Set(rows.map((r) => r.linkId));
    });

    const o1 = await visibleTo(orgContext(O1, P));
    expect(o1.has(own.linkId)).toBe(true);
    expect(o1.has(fleet.linkId)).toBe(true);
    expect(o1.has(sibling.linkId)).toBe(false);
    expect(o1.has(foreignFleet.linkId)).toBe(false);
    const oq = await visibleTo(orgContext(OQ, Q));
    expect([...oq]).toEqual([foreignFleet.linkId]);

    // The SELECT branch grants no write: an org user's update of its partner's
    // trigger rows matches nothing.
    const updated = await withDbAccessContext(orgContext(O1, P), async () => {
      const { db } = await import('../../db');
      return db.update(configPolicyAutomationTriggers).set({ cronExpression: '5 5 * * *' })
        .where(eq(configPolicyAutomationTriggers.featureLinkId, fleet.linkId))
        .returning({ id: configPolicyAutomationTriggers.id });
    });
    expect(updated).toEqual([]);

    // A trigger row cannot be written under another org's automation.
    let raised: unknown;
    await withDbAccessContext(orgContext(O1, P), async () => {
      const { db } = await import('../../db');
      await db.insert(configPolicyAutomationTriggers).values({
        automationId: sibling.ids[0]!,
        featureLinkId: sibling.linkId,
        triggerKey: crypto.randomUUID(),
        kind: 'event',
        eventType: 'device.online',
      });
    }).catch((err) => { raised = err; });
    const code = (raised as { cause?: { code?: string }; code?: string } | undefined)?.cause?.code
      ?? (raised as { code?: string } | undefined)?.code;
    expect(code).toBe('42501');

    // Nor bound to an item of another link: the composite key refuses a
    // feature_link_id that is not the item's own.
    raised = undefined;
    await withDbAccessContext(orgContext(O1, P), async () => {
      const { db } = await import('../../db');
      const second = await seedAutomationLink({ orgId: O1 }, [{ name: 'Second', triggerType: 'manual' }], null);
      await db.insert(configPolicyAutomationTriggers).values({
        automationId: sibling.ids[0]!,
        featureLinkId: second.linkId,
        triggerKey: crypto.randomUUID(),
        kind: 'event',
        eventType: 'device.online',
      });
    }).catch((err) => { raised = err; });
    const fkCode = (raised as { cause?: { code?: string }; code?: string } | undefined)?.cause?.code
      ?? (raised as { code?: string } | undefined)?.code;
    expect(['23503', '23001']).toContain(fkCode);
  });

  runDb('the partner export projection lists triggers and quietPeriodMinutes', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const link = await seedAutomationLink({ orgId: O1 }, [
      { name: 'With rows', triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'Europe/Berlin' },
      { name: 'Legacy only', triggerType: 'event', eventType: 'device.enrolled' },
      { name: 'Manual', triggerType: 'manual' },
    ], null);
    const key = crypto.randomUUID();
    const db = getTestDb();
    await db.insert(configPolicyAutomationTriggers).values({
      automationId: link.ids[0]!, featureLinkId: link.linkId, triggerKey: key,
      kind: 'schedule', cronExpression: '0 2 * * *', timezone: 'Europe/Berlin',
    });
    await db.update(configPolicyAutomations).set({ quietPeriodMinutes: 15 }).where(eq(configPolicyAutomations.id, link.ids[0]!));

    const [projected] = await db.execute(sql`
      SELECT public.breeze_partner_export_effective_policy_settings(
        ${link.linkId}::uuid, 'automation', NULL::jsonb
      ) AS settings`,
    ) as unknown as Array<{ settings: { items: Item[] } }>;
    expect(projected!.settings.items.map((i) => ({ name: i.name, quietPeriodMinutes: i.quietPeriodMinutes, triggers: i.triggers }))).toEqual([
      { name: 'With rows', quietPeriodMinutes: 15, triggers: [{ id: key, kind: 'schedule', cron: '0 2 * * *', timezone: 'Europe/Berlin' }] },
      // No trigger rows: the legacy single trigger, keyed by the item key.
      { name: 'Legacy only', quietPeriodMinutes: 60, triggers: [{ id: link.keys[1], kind: 'event', eventType: 'device.enrolled' }] },
      { name: 'Manual', quietPeriodMinutes: 60, triggers: [] },
    ]);
  });

  runDb('editing a trigger invalidates the partner export', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const O2 = (await createOrganization({ partnerId: P }))!.id;
    const fleet = await seedAutomationLink({ partnerId: P }, [{ name: 'Fleet', triggerType: 'schedule', cronExpression: '0 2 * * *' }], null);
    const db = getTestDb();
    const [trigger] = await db.insert(configPolicyAutomationTriggers).values({
      automationId: fleet.ids[0]!, featureLinkId: fleet.linkId, triggerKey: crypto.randomUUID(),
      kind: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC',
    }).returning({ id: configPolicyAutomationTriggers.id });

    const stamps = async () => new Map((await db.execute(sql`
      SELECT org_id::text AS org, updated_at FROM partner_export_configuration_org_state
       WHERE resource = 'configuration-policies' AND org_id IN (${O1}::uuid, ${O2}::uuid)`,
    ) as unknown as Array<{ org: string; updated_at: Date }>).map((r) => [r.org, new Date(r.updated_at).getTime()]));

    const before = await stamps();
    expect(before.size).toBe(2);
    await db.update(configPolicyAutomationTriggers).set({ cronExpression: '0 3 * * *' }).where(eq(configPolicyAutomationTriggers.id, trigger!.id));
    const afterUpdate = await stamps();
    for (const org of [O1, O2]) expect(afterUpdate.get(org)!).toBeGreaterThan(before.get(org)!);
    await db.delete(configPolicyAutomationTriggers).where(eq(configPolicyAutomationTriggers.id, trigger!.id));
    const afterDelete = await stamps();
    for (const org of [O1, O2]) expect(afterDelete.get(org)!).toBeGreaterThan(afterUpdate.get(org)!);
  });

  runDb('a policy saved by legacy code (rows re-inserted without trigger rows) reads as its legacy single trigger', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const link = await seedAutomationLink({ orgId: O1 }, [
      { name: 'Nightly', triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/Chicago' },
    ], null);
    // A save through current code writes the item's trigger row.
    await withDbAccessContext(SYSTEM_CTX, () => updateFeatureLink(link.linkId, {
      inlineSettings: { items: [{ name: 'Nightly', itemKey: link.keys[0], triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/Chicago', actions: [{ type: 'create_alert', severity: 'low', message: 'nightly' }] }] },
    }, link.policyId));
    const db = getTestDb();
    const [written] = await db.select().from(configPolicyAutomationTriggers).where(eq(configPolicyAutomationTriggers.featureLinkId, link.linkId));
    expect(written).toMatchObject({ kind: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/Chicago' });

    // An older replica saves the link: it deletes the live rows and inserts
    // them again from the legacy fields only, so no trigger row survives.
    await db.delete(configPolicyAutomations).where(and(eq(configPolicyAutomations.featureLinkId, link.linkId)));
    await db.insert(configPolicyAutomations).values({
      featureLinkId: link.linkId, name: 'Nightly', triggerType: 'schedule', cronExpression: '0 4 * * *',
      timezone: 'America/Chicago', actions: [], sortOrder: 0, itemKey: link.keys[0]!,
    });
    expect(await db.select().from(configPolicyAutomationTriggers).where(eq(configPolicyAutomationTriggers.featureLinkId, link.linkId))).toEqual([]);

    // It reads as its legacy single trigger, keyed by the item key ...
    const links = await withDbAccessContext(SYSTEM_CTX, () => listFeatureLinks(link.policyId));
    const items = (links.find((l) => l.id === link.linkId)!.inlineSettings as { items: Item[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      name: 'Nightly', triggerType: 'schedule', cronExpression: '0 4 * * *', quietPeriodMinutes: 60,
      triggers: [{ id: link.keys[0], kind: 'schedule', cron: '0 4 * * *', timezone: 'America/Chicago' }],
    });

    // ... and it still runs: the schedule scan, which reads the legacy
    // columns in this release, finds it with the older replica's schedule.
    await db.insert(configPolicyAssignments).values({ configPolicyId: link.policyId, level: 'organization', targetId: O1 });
    const scanned = await withDbAccessContext(SYSTEM_CTX, () => scanScheduledAutomations());
    const mine = scanned.filter((row) => row.policyId === link.policyId);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.automation).toMatchObject({ name: 'Nightly', cronExpression: '0 4 * * *', timezone: 'America/Chicago', itemKey: link.keys[0] });
  });

  runDb('after the backfill every existing item reads back with its legacy fields and the scan finds the same items', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const link = await seedAutomationLink({ orgId: O1 }, [
      { name: 'Nightly', triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/New_York' },
      { name: 'Online', triggerType: 'event', eventType: 'device.online' },
      { name: 'Manual', triggerType: 'manual' },
    ], (keys) => ({ items: [
      { name: 'Nightly', itemKey: keys[0] }, { name: 'Online', itemKey: keys[1] }, { name: 'Manual', itemKey: keys[2] },
    ] }));
    const db = getTestDb();
    await db.insert(configPolicyAssignments).values({ configPolicyId: link.policyId, level: 'organization', targetId: O1 });
    const legacyView = (items: Item[]) => items.map(({ triggers: _t, quietPeriodMinutes: _q, ...rest }) => rest);

    const readBefore = await withDbAccessContext(SYSTEM_CTX, () => listFeatureLinks(link.policyId));
    const scanBefore = await withDbAccessContext(SYSTEM_CTX, () => scanScheduledAutomations());
    // The backfill, applied for real this time (the whole file).
    await replayMigration(MIGRATION);
    const readAfter = await withDbAccessContext(SYSTEM_CTX, () => listFeatureLinks(link.policyId));
    const scanAfter = await withDbAccessContext(SYSTEM_CTX, () => scanScheduledAutomations());

    const itemsOf = (links: Awaited<ReturnType<typeof listFeatureLinks>>) =>
      (links.find((l) => l.id === link.linkId)!.inlineSettings as { items: Item[] }).items;
    expect(legacyView(itemsOf(readAfter))).toEqual(legacyView(itemsOf(readBefore)));
    const rows = await db.select().from(configPolicyAutomationTriggers)
      .where(eq(configPolicyAutomationTriggers.featureLinkId, link.linkId))
      .orderBy(asc(configPolicyAutomationTriggers.kind));
    expect(rows.map((r) => r.kind)).toEqual(['event', 'schedule']);
    expect(itemsOf(readAfter).map((i) => i.triggers)).toEqual([
      [{ id: rows[1]!.triggerKey, kind: 'schedule', cron: '0 2 * * *', timezone: 'America/New_York' }],
      [{ id: rows[0]!.triggerKey, kind: 'event', eventType: 'device.online' }],
      [],
    ]);
    const scanned = (list: typeof scanBefore) => list
      .filter((row) => row.policyId === link.policyId)
      .map((row) => ({ id: row.automation.id, cron: row.automation.cronExpression, timezone: row.automation.timezone }));
    expect(scanned(scanAfter)).toEqual(scanned(scanBefore));
    expect(scanned(scanAfter)).toHaveLength(1);
  });
});
