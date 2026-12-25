/**
 * Live-Postgres proof for
 * 2027-02-28-210000-config-policy-automation-existing-quiet-period.sql (#13824):
 * an automation a configuration policy had before the quiet period was applied
 * gets the period 0, on its row and in the link's JSON mirror.
 *
 * setup.ts has already applied the migration to an empty database, so it never
 * met a row there. Each case seeds rows as v0.133.0 left them and runs the file
 * as a dedicated NOSUPERUSER NOBYPASSRLS role with only the privileges it
 * needs, so FORCE RLS applies and a missing system-scope election would match
 * zero rows here as it would in production.
 *
 * Run (through the worktree's integration mutex):
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/configPolicyAutomationExistingQuietPeriod.integration.test.ts
 */
import './setup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { listFeatureLinks, updateFeatureLink } from '../../services/configurationPolicy';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const MIGRATION_FILE = join(
  __dirname,
  '../../../migrations/2027-02-28-210000-config-policy-automation-existing-quiet-period.sql',
);
const MIGRATOR = 'breeze_test_cp_automation_quiet_migrator';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

async function asAdmin(statement: string): Promise<void> {
  const admin = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    await admin.unsafe(statement);
  } finally {
    await admin.end();
  }
}

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  await asAdmin(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR}') THEN
        CREATE ROLE ${MIGRATOR} NOLOGIN NOSUPERUSER NOBYPASSRLS;
      END IF;
    END $$;
    GRANT USAGE ON SCHEMA public TO ${MIGRATOR};
    GRANT SELECT ON public.config_policy_automation_triggers, public.configuration_policies TO ${MIGRATOR};
    GRANT SELECT, UPDATE ON public.config_policy_automations, public.config_policy_feature_links,
      public.partners, public.organizations TO ${MIGRATOR};
    GRANT EXECUTE ON FUNCTION public.breeze_partner_export_lock_partners_exclusive(uuid[]) TO ${MIGRATOR};
    GRANT EXECUTE ON FUNCTION public.breeze_partner_export_lock_orgs_under_exclusive_partners(uuid[], uuid[]) TO ${MIGRATOR};
  `);
});

afterAll(async () => {
  if (!process.env.DATABASE_URL) return;
  await asAdmin(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR}') THEN
        EXECUTE 'DROP OWNED BY ${MIGRATOR}';
        EXECUTE 'DROP ROLE ${MIGRATOR}';
      END IF;
    END $$;
  `);
});

/** The partners the last run of the file had locked exclusively for the partner export. */
let lockedPartners: string[] = [];

/** Runs the file once, committed, as the migrator role; its counts. */
async function migrate(applicationName = 'quiet-migration'): Promise<{ items: number; links: number }> {
  const notices: string[] = [];
  const client = postgres(process.env.DATABASE_URL!, {
    max: 1,
    connection: { application_name: applicationName },
    onnotice: (notice) => notices.push(String(notice.message ?? '')),
  });
  try {
    await client.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('breeze.scope', 'none', true)`);
      await tx.unsafe(`SET LOCAL ROLE ${MIGRATOR}`);
      const [role] = await tx.unsafe<{ rolsuper: boolean; rolbypassrls: boolean }[]>(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
      await tx.unsafe(readFileSync(MIGRATION_FILE, 'utf8'));
      const [locks] = await tx.unsafe<{ partners: string | null }[]>(
        `SELECT current_setting('breeze.partner_export_exclusive_partner_locks', true) AS partners`,
      );
      lockedPartners = (locks!.partners ?? '').split(',').filter(Boolean);
    });
  } finally {
    await client.end();
  }
  const count = (name: string) => {
    const line = notices.find((n) => n.startsWith(`config_policy_automation_quiet_period ${name}=`));
    if (!line) throw new Error(`no notice for ${name}: ${notices.join(' / ')}`);
    return Number(line.split('=')[1]);
  };
  return { items: count('items_set_to_0'), links: count('links_mirrored') };
}

type Item = Record<string, unknown>;
interface RowSeed {
  name: string;
  /** Trigger rows; the item's legacy columns describe a schedule, or `manual` with none. */
  triggers: number;
  quiet?: number;
  retired?: boolean;
  /** The row of another seed whose item key this one shares (a retired row beside the live one). */
  itemKey?: string;
  id?: string;
}

/** When every seeded row was last saved: long before the migration. */
const SAVED_AT = new Date('2027-01-05T08:00:00Z');

const action = { type: 'create_alert', severity: 'low', message: 'synthetic' };

/** A policy with an automation link; `mirror` builds the link's items (default: the live rows, as the save writes them). */
async function seedLink(
  owner: { orgId?: string; partnerId?: string; status?: 'active' | 'inactive' | 'archived' },
  rows: RowSeed[],
  mirror?: (keys: string[]) => unknown,
) {
  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies).values({
    orgId: owner.orgId ?? null,
    partnerId: owner.partnerId ?? null,
    name: `policy ${Math.random()}`,
    ...(owner.status ? { status: owner.status } : {}),
  }).returning({ id: configurationPolicies.id });
  const [link] = await db.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'automation', inlineSettings: null })
    .returning({ id: configPolicyFeatureLinks.id });
  const keys: string[] = [];
  const ids: string[] = [];
  const items: Item[] = [];
  for (const [index, row] of rows.entries()) {
    const manual = row.triggers === 0;
    const [inserted] = await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id,
      name: row.name,
      triggerType: manual ? 'manual' : 'schedule',
      cronExpression: manual ? null : '*/15 * * * *',
      timezone: 'UTC',
      actions: [action],
      sortOrder: index,
      // Left out for 60: the column default, which is what v0.133.0 stored.
      ...(row.quiet === undefined ? {} : { quietPeriodMinutes: row.quiet }),
      ...(row.itemKey ? { itemKey: row.itemKey } : {}),
      ...(row.id ? { id: row.id } : {}),
      updatedAt: SAVED_AT,
      ...(row.retired ? { retiredAt: new Date(), retiredReason: 'converted' } : {}),
    }).returning({ id: configPolicyAutomations.id, itemKey: configPolicyAutomations.itemKey });
    keys.push(inserted!.itemKey);
    ids.push(inserted!.id);
    const triggers = Array.from({ length: row.triggers }, (_, n) => ({
      id: crypto.randomUUID(), kind: 'schedule' as const, cron: n === 0 ? '*/15 * * * *' : `${n} 1 * * *`, timezone: 'UTC',
    }));
    for (const [sortOrder, trigger] of triggers.entries()) {
      await db.insert(configPolicyAutomationTriggers).values({
        automationId: inserted!.id, featureLinkId: link!.id, triggerKey: trigger.id,
        kind: trigger.kind, cronExpression: trigger.cron, timezone: trigger.timezone, sortOrder,
      });
    }
    if (!row.retired) {
      items.push({
        name: row.name, itemKey: inserted!.itemKey, triggerType: manual ? 'manual' : 'schedule',
        ...(manual ? {} : { cronExpression: '*/15 * * * *', timezone: 'UTC' }),
        actions: [action], triggers, quietPeriodMinutes: row.quiet ?? 60,
      });
    }
  }
  await db.update(configPolicyFeatureLinks)
    .set({ inlineSettings: mirror ? mirror(keys) : { items }, updatedAt: SAVED_AT })
    .where(eq(configPolicyFeatureLinks.id, link!.id));
  return { policyId: policy!.id, linkId: link!.id, keys, ids };
}

async function rowValues(ids: string[]): Promise<number[]> {
  const rows = await getTestDb()
    .select({ id: configPolicyAutomations.id, quiet: configPolicyAutomations.quietPeriodMinutes })
    .from(configPolicyAutomations).where(inArray(configPolicyAutomations.id, ids));
  return ids.map((id) => rows.find((row) => row.id === id)!.quiet);
}

async function linkRow(linkId: string) {
  const [link] = await getTestDb().select().from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.id, linkId));
  return link!;
}

const mirrorItems = async (linkId: string): Promise<Item[]> =>
  ((await linkRow(linkId)).inlineSettings as { items: Item[] }).items;

/** Every live row's value equals its mirror item's. */
async function expectMirrorEqualsRows(linkId: string): Promise<void> {
  const rows = await getTestDb()
    .select({ itemKey: configPolicyAutomations.itemKey, quiet: configPolicyAutomations.quietPeriodMinutes })
    .from(configPolicyAutomations)
    .where(and(eq(configPolicyAutomations.featureLinkId, linkId), isNull(configPolicyAutomations.retiredAt)));
  const items = await mirrorItems(linkId);
  expect(new Map(items.map((item) => [item.itemKey, item.quietPeriodMinutes])))
    .toEqual(new Map(rows.map((row) => [row.itemKey, row.quiet])));
}

async function org() {
  const partnerId = (await createPartner())!.id;
  return { partnerId, orgId: (await createOrganization({ partnerId }))!.id };
}

describe('2027-02-28-210000 existing config-policy automations keep their rhythm (#13824)', () => {
  runDb('an item with no or one trigger and 60 gets 0; several triggers or another value keep theirs; the mirror equals the rows', async () => {
    const { orgId, partnerId } = await org();
    const seeds: RowSeed[] = [
      { name: 'manual 60', triggers: 0 },
      { name: 'one 60', triggers: 1 },
      { name: 'two 60', triggers: 2 },
      { name: 'one 0', triggers: 1, quiet: 0 },
      { name: 'one 15', triggers: 1, quiet: 15 },
      { name: 'one 1440', triggers: 1, quiet: 1440 },
      { name: 'manual 30', triggers: 0, quiet: 30 },
      { name: 'two 30', triggers: 2, quiet: 30 },
    ];
    const expected = [0, 0, 60, 0, 15, 1440, 30, 30];
    const own = await seedLink({ orgId }, seeds);
    const fleet = await seedLink({ partnerId }, seeds);
    const before = await linkRow(own.linkId);

    expect(await migrate()).toEqual({ items: 4, links: 2 });
    for (const link of [own, fleet]) {
      expect(await rowValues(link.ids)).toEqual(expected);
      expect((await mirrorItems(link.linkId)).map((item) => item.quietPeriodMinutes)).toEqual(expected);
      await expectMirrorEqualsRows(link.linkId);
    }
    // Nobody edited an item: its own time of the last save stays, too.
    const saved = await getTestDb().select({ at: configPolicyAutomations.updatedAt }).from(configPolicyAutomations)
      .where(inArray(configPolicyAutomations.id, [...own.ids, ...fleet.ids]));
    expect(new Set(saved.map((row) => row.at.toISOString()))).toEqual(new Set([SAVED_AT.toISOString()]));
    // Nothing else of the link changed, and nobody edited it.
    const after = await linkRow(own.linkId);
    const without = (value: unknown) => (value as { items: Item[] }).items.map(({ quietPeriodMinutes: _q, ...rest }) => rest);
    expect(without(after.inlineSettings)).toEqual(without(before.inlineSettings));
    expect(after.updatedAt).toEqual(SAVED_AT);
  });

  runDb('retired rows, and rows of inactive and archived policies, are judged like live ones', async () => {
    const { orgId } = await org();
    const retired = await seedLink({ orgId }, [
      { name: 'live 45', triggers: 1, quiet: 45 },
      { name: 'converted', triggers: 1, retired: true },
      { name: 'converted, several', triggers: 2, retired: true },
      { name: 'converted, 20', triggers: 1, quiet: 20, retired: true },
    ]);
    const inactive = await seedLink({ orgId, status: 'inactive' }, [{ name: 'a', triggers: 1 }]);
    const archived = await seedLink({ orgId, status: 'archived' }, [{ name: 'b', triggers: 1 }]);

    // The first link's mirror holds only the live item, which keeps 45.
    expect(await migrate()).toEqual({ items: 3, links: 2 });
    expect(await rowValues(retired.ids)).toEqual([45, 0, 60, 20]);
    expect(await rowValues([...inactive.ids, ...archived.ids])).toEqual([0, 0]);
    for (const link of [retired, inactive, archived]) await expectMirrorEqualsRows(link.linkId);
  });

  runDb('a mirror item is matched by its key alone: a missing value is written, a stray or odd one is left', async () => {
    const { orgId } = await org();
    const stray = '0b9a1a3e-4f2e-4c39-9d0e-6a1f1d9f0c11';
    const link = await seedLink({ orgId }, [
      { name: 'No value', triggers: 1 },
      { name: 'Upper-case key', triggers: 1 },
      { name: 'Several', triggers: 2 },
    ], (keys) => ({
      note: 'kept',
      items: [
        { name: 'No value', itemKey: keys[0] },
        { name: 'Upper-case key', itemKey: keys[1]!.toUpperCase(), quietPeriodMinutes: 60 },
        { name: 'Several', itemKey: keys[2], quietPeriodMinutes: 60 },
        { name: 'Stray', itemKey: stray, quietPeriodMinutes: 60 },
        { name: 'Hand-written', itemKey: 'not-a-uuid', quietPeriodMinutes: 60 },
        { name: 'No key', quietPeriodMinutes: 60 },
        'not an object',
      ],
    }));
    const noList = await seedLink({ orgId }, [{ name: 'x', triggers: 1 }], () => ({ items: 'nonsense' }));
    const none = await seedLink({ orgId }, [{ name: 'y', triggers: 1 }], () => null);

    expect(await migrate()).toEqual({ items: 4, links: 1 });
    expect((await linkRow(link.linkId)).inlineSettings).toEqual({
      note: 'kept',
      items: [
        { name: 'No value', itemKey: link.keys[0], quietPeriodMinutes: 0 },
        { name: 'Upper-case key', itemKey: link.keys[1]!.toUpperCase(), quietPeriodMinutes: 0 },
        { name: 'Several', itemKey: link.keys[2], quietPeriodMinutes: 60 },
        { name: 'Stray', itemKey: stray, quietPeriodMinutes: 60 },
        { name: 'Hand-written', itemKey: 'not-a-uuid', quietPeriodMinutes: 60 },
        { name: 'No key', quietPeriodMinutes: 60 },
        'not an object',
      ],
    });
    expect((await linkRow(noList.linkId)).inlineSettings).toEqual({ items: 'nonsense' });
    expect((await linkRow(none.linkId)).inlineSettings).toBeNull();
  });

  runDb('where a retired and a live item share a key, the mirror item is the live one', async () => {
    const { orgId } = await org();
    // The retired row's id sorts first, so only the preference for live rows decides.
    const id = (first: string, n: number) => `${first.repeat(8)}-0000-4000-8000-00000000000${n}`;
    const keyA = crypto.randomUUID();
    const keyB = crypto.randomUUID();
    const link = await seedLink({ orgId }, [
      { name: 'A retired', triggers: 1, retired: true, itemKey: keyA, id: id('0', 1) },
      { name: 'A live', triggers: 1, quiet: 45, itemKey: keyA, id: id('f', 1) },
      { name: 'B retired', triggers: 1, quiet: 30, retired: true, itemKey: keyB, id: id('0', 2) },
      { name: 'B live', triggers: 1, itemKey: keyB, id: id('f', 2) },
    ]);
    expect(await migrate()).toEqual({ items: 2, links: 1 });
    expect(await rowValues(link.ids)).toEqual([0, 45, 30, 0]);
    expect((await mirrorItems(link.linkId)).map((item) => item.quietPeriodMinutes)).toEqual([45, 0]);
  });

  runDb('a partner-wide policy\'s partner is locked, also when it has no organization', async () => {
    const partnerId = (await createPartner())!.id;
    const other = await org();
    const link = await seedLink({ partnerId }, [{ name: 'fleet', triggers: 1 }]);
    await seedLink({ partnerId: other.partnerId }, [{ name: 'chosen', triggers: 1, quiet: 15 }]);
    expect(await migrate()).toEqual({ items: 1, links: 1 });
    expect(lockedPartners).toEqual([partnerId]);
    expect(await rowValues(link.ids)).toEqual([0]);
  });

  it.runIf(!!process.env.DATABASE_URL).each(['organization', 'partner'] as const)(
    'a save in flight while the migration waits for its locks gets 0 as well (%s)', async (owner) => {
      const { orgId, partnerId } = await org();
      const link = await seedLink(owner === 'organization' ? { orgId } : { partnerId }, [{ name: 'before', triggers: 1 }]);
      const [item] = await mirrorItems(link.linkId);
      const { quietPeriodMinutes: _q, ...withoutPeriod } = item!;

      let commit!: () => void;
      const mayCommit = new Promise<void>((resolve) => { commit = resolve; });
      let written!: () => void;
      const isWritten = new Promise<void>((resolve) => { written = resolve; });
      const save = withDbAccessContext(SYSTEM_CTX, async () => {
        await updateFeatureLink(link.linkId, { inlineSettings: { items: [{ ...withoutPeriod, name: 'renamed' }] } }, link.policyId);
        written();
        await mayCommit;
      });
      await Promise.race([isWritten, save]);

      const name = `quiet-migration-${crypto.randomUUID().slice(0, 8)}`;
      const migration = migrate(name);
      // Handled from the start: a failure before the wait is reported below, by its own error.
      const settled = Promise.allSettled([save, migration]);
      try {
        await vi.waitFor(async () => {
          const [session] = await getTestDb().execute(sql`
            SELECT wait_event_type AS waits FROM pg_stat_activity WHERE application_name = ${name}`,
          ) as unknown as Array<{ waits: string | null }>;
          expect(session?.waits).toBe('Lock');
        }, { timeout: 10_000, interval: 50 });
      } finally {
        // Nothing of this test may still write when the next one starts.
        commit();
        await settled;
      }
      await save;
      expect(await migration).toEqual({ items: 1, links: 1 });

      const [row] = await getTestDb().select().from(configPolicyAutomations).where(eq(configPolicyAutomations.featureLinkId, link.linkId));
      expect(row).toMatchObject({ name: 'renamed', itemKey: link.keys[0], quietPeriodMinutes: 0 });
      expect(row!.id).not.toBe(link.ids[0]);
      expect((await mirrorItems(link.linkId)).map((i) => [i.name, i.quietPeriodMinutes])).toEqual([['renamed', 0]]);
    });

  runDb('a second run right away changes nothing; a later one would take 60 from an item made after the upgrade', async () => {
    const { orgId } = await org();
    const old = await seedLink({ orgId }, [{ name: 'old', triggers: 1 }]);
    expect(await migrate()).toEqual({ items: 1, links: 1 });
    expect(await migrate()).toEqual({ items: 0, links: 0 });
    expect(await rowValues(old.ids)).toEqual([0]);

    // Why the ledger runs the file once: the header names this effect.
    const fresh = await seedLink({ orgId }, [{ name: 'made after the upgrade', triggers: 1 }]);
    expect(await rowValues(fresh.ids)).toEqual([60]);
    expect(await migrate()).toEqual({ items: 1, links: 1 });
    expect(await rowValues(fresh.ids)).toEqual([0]);
  });

  runDb('the column default stays 60', async () => {
    const [column] = await getTestDb().execute(sql`
      SELECT column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'config_policy_automations' AND column_name = 'quiet_period_minutes'`,
    ) as unknown as Array<{ column_default: string }>;
    expect(column!.column_default).toBe('60');
  });

  runDb('a save of an existing item keeps its 0, also with a second trigger; an item added beside it starts with 60', async () => {
    const { orgId } = await org();
    const link = await seedLink({ orgId }, [{ name: 'old', triggers: 1 }]);
    await migrate();
    const save = (items: Item[]) => withDbAccessContext(SYSTEM_CTX, () => updateFeatureLink(link.linkId, { inlineSettings: { items } }, link.policyId));
    const read = async () => {
      const links = await withDbAccessContext(SYSTEM_CTX, () => listFeatureLinks(link.policyId));
      return (links.find((l) => l.id === link.linkId)!.inlineSettings as { items: Item[] }).items;
    };

    const [asRead] = await read();
    expect(asRead!.quietPeriodMinutes).toBe(0);

    // Sent back as it was read.
    await save([{ ...asRead!, name: 'renamed' }]);
    expect((await read())[0]).toMatchObject({ name: 'renamed', quietPeriodMinutes: 0 });

    // Sent without the field, with a second trigger, and a new item beside it.
    const { quietPeriodMinutes: _q, triggerType: _t, cronExpression: _c, timezone: _z, eventType: _e, ...rest } = (await read())[0]!;
    await save([
      { ...rest, triggers: [...(rest.triggers as Item[]), { kind: 'event', eventType: 'device.online' }] },
      { name: 'new', triggers: [{ kind: 'schedule', cron: '0 * * * *', timezone: 'UTC' }], actions: [action] },
    ]);
    const saved = await read();
    expect(saved.map((item) => [item.name, (item.triggers as Item[]).length, item.quietPeriodMinutes]))
      .toEqual([['renamed', 2, 0], ['new', 1, 60]]);
    await expectMirrorEqualsRows(link.linkId);
  });

  runDb('the owning organizations\' configuration policies are marked changed for the partner export, others are not', async () => {
    const { orgId, partnerId } = await org();
    const sibling = (await createOrganization({ partnerId }))!.id;
    const other = await org();
    const own = await seedLink({ orgId }, [{ name: 'one', triggers: 1 }]);
    await seedLink({ orgId: other.orgId }, [{ name: 'chosen', triggers: 1, quiet: 15 }]);
    const stamps = async () => new Map((await getTestDb().execute(sql`
      SELECT org_id::text AS org, updated_at FROM partner_export_configuration_org_state
       WHERE resource = 'configuration-policies' AND org_id IN (${orgId}::uuid, ${sibling}::uuid, ${other.orgId}::uuid)`,
    ) as unknown as Array<{ org: string; updated_at: Date }>).map((r) => [r.org, new Date(r.updated_at).getTime()]));
    const before = await stamps();
    expect(before.get(orgId)).toBeDefined();
    expect(before.get(other.orgId)).toBeDefined();

    await migrate();
    const after = await stamps();
    expect(after.get(orgId)!).toBeGreaterThan(before.get(orgId)!);
    expect(after.get(sibling)).toBe(before.get(sibling));
    expect(after.get(other.orgId)).toBe(before.get(other.orgId));
    expect(await rowValues(own.ids)).toEqual([0]);
  });
});
