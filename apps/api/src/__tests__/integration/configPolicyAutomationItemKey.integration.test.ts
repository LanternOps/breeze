/**
 * Live-Postgres proof for 2027-02-17-100200-config-policy-automation-item-key.sql
 * (#13827): every config-policy automation item has a stable `item_key`.
 *
 * setup.ts has already applied the migration to an empty database, so its
 * backfill never met a row there. Each backfill case seeds automation rows,
 * then, in one transaction that is rolled back at the end, makes the column
 * nullable again, clears the seeded keys and replays:
 *   - the data section (between the `@data-section-start` and
 *     `@data-section-end` markers) as a dedicated NOSUPERUSER NOBYPASSRLS
 *     role with only the privileges that section needs, so FORCE RLS applies
 *     and a missing system-scope election would match zero rows here as it
 *     would in production;
 *   - the tail (SET NOT NULL) as the test superuser, which owns the table.
 * The function redefinition above the data section is never replayed: a
 * later migration may redefine it, and a replay would downgrade it.
 *
 * Run (through the worktree's integration mutex):
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/configPolicyAutomationItemKey.integration.test.ts
 */
import './setup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configPolicyAutomations, configPolicyFeatureLinks, configurationPolicies } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const MIGRATION_FILE = join(
  __dirname,
  '../../../migrations/2027-02-17-100200-config-policy-automation-item-key.sql',
);
const DATA_START = '-- @data-section-start';
const DATA_END = '-- @data-section-end';
const MIGRATOR = 'breeze_test_cp_automation_item_key_migrator';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLLBACK = 'item-key-test-rollback';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function migrationSections(): { data: string; tail: string } {
  const text = readFileSync(MIGRATION_FILE, 'utf8');
  const start = text.indexOf(DATA_START);
  const end = text.indexOf(DATA_END);
  if (start === -1 || end === -1 || end < start) throw new Error('migration lost its data-section markers');
  return { data: text.slice(start, end), tail: text.slice(end) };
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
    // both written tables update partners / organizations).
    await admin.unsafe(`
      GRANT USAGE ON SCHEMA public TO ${MIGRATOR};
      GRANT SELECT, UPDATE ON public.config_policy_automations, public.config_policy_feature_links,
        public.partners, public.organizations TO ${MIGRATOR};
      GRANT SELECT ON public.configuration_policies TO ${MIGRATOR};
      GRANT EXECUTE ON FUNCTION public.breeze_partner_export_lock_partners_exclusive(uuid[]) TO ${MIGRATOR};
      GRANT EXECUTE ON FUNCTION public.breeze_partner_export_lock_orgs_under_exclusive_partners(uuid[], uuid[]) TO ${MIGRATOR};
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

type Counts = { keyed?: number; mirrored?: number; skipped?: number };

function parseNotices(notices: string[]): Counts {
  const out: Counts = {};
  for (const n of notices) {
    const match = /^config_policy_automation_item_key (\w+)=(\d+)$/.exec(n);
    if (match?.[1] === 'rows_keyed') out.keyed = Number(match[2]);
    if (match?.[1] === 'links_mirrored') out.mirrored = Number(match[2]);
    if (match?.[1] === 'links_skipped') out.skipped = Number(match[2]);
  }
  return out;
}

type Item = Record<string, unknown>;
type RowSeed = { name: string; sortOrder: number; retired?: boolean };

async function seedAutomationLink(owner: { orgId?: string; partnerId?: string }, mirror: unknown, rows: RowSeed[]) {
  const db = getTestDb();
  const [policy] = await db
    .insert(configurationPolicies)
    .values({ orgId: owner.orgId ?? null, partnerId: owner.partnerId ?? null, name: `policy ${Math.random()}` })
    .returning({ id: configurationPolicies.id });
  const [link] = await db
    .insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'automation', inlineSettings: mirror })
    .returning({ id: configPolicyFeatureLinks.id });
  if (rows.length > 0) {
    await db.insert(configPolicyAutomations).values(rows.map((row) => ({
      featureLinkId: link!.id,
      name: row.name,
      triggerType: 'manual',
      actions: [],
      sortOrder: row.sortOrder,
      ...(row.retired ? { retiredAt: new Date(), retiredReason: 'converted' } : {}),
    })));
  }
  return link!.id;
}

type Snapshot = Map<string, { mirror: Item[] | null; rows: Array<{ name: string; key: string | null; retired: boolean }> }>;

async function snapshot(tx: postgres.TransactionSql, linkIds: string[]): Promise<Snapshot> {
  const links = await tx.unsafe<{ id: string; inline: { items?: Item[] } | null }[]>(
    `SELECT id, inline_settings AS inline FROM config_policy_feature_links WHERE id = ANY($1::uuid[])`,
    [linkIds],
  );
  const rows = await tx.unsafe<{ link: string; name: string; key: string | null; retired: boolean }[]>(
    `SELECT feature_link_id AS link, name, item_key::text AS key, retired_at IS NOT NULL AS retired
       FROM config_policy_automations WHERE feature_link_id = ANY($1::uuid[])
      ORDER BY sort_order, id`,
    [linkIds],
  );
  const out: Snapshot = new Map();
  for (const link of links) {
    out.set(link.id, {
      mirror: Array.isArray(link.inline?.items) ? link.inline!.items! : null,
      rows: rows.filter((r) => r.link === link.id).map(({ name, key, retired }) => ({ name, key, retired })),
    });
  }
  return out;
}

/**
 * Clears the seeded keys under a nullable column, replays the data section
 * `times` times as the migrator role and the tail once as the superuser, hands
 * the per-run counts and the state after each run to `check`, and rolls back.
 */
async function replayBackfill(
  linkIds: string[],
  times: number,
  check: (runs: Array<{ counts: Counts; state: Snapshot }>) => void,
) {
  const { data, tail } = migrationSections();
  const notices: string[] = [];
  const client = postgres(process.env.DATABASE_URL!, {
    max: 1,
    onnotice: (notice) => notices.push(String(notice.message ?? '')),
  });
  try {
    await client.begin(async (tx) => {
      await tx.unsafe('ALTER TABLE public.config_policy_automations ALTER COLUMN item_key DROP NOT NULL');
      // Triggers off for the test's own clearing write, so it takes no
      // partner-export locks ahead of the migration's ordered ones.
      await tx.unsafe(`SET LOCAL session_replication_role = replica`);
      await tx.unsafe(
        `UPDATE public.config_policy_automations SET item_key = NULL WHERE feature_link_id = ANY($1::uuid[])`,
        [linkIds],
      );
      await tx.unsafe(`SET LOCAL session_replication_role = origin`);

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
        await tx.unsafe(tail);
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

describe('2027-02-17-100200 config-policy automation item key (#13827)', () => {
  runDb('the backfill keys every live row and mirrors the key into the link settings', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    // A partner with no organizations: its partner-wide policy's link takes no
    // org locks but is still written.
    const Q = (await createPartner())!.id;
    const kept = '0b9a1a3e-4f2e-4c39-9d0e-6a1f1d9f0c11';

    const lOrg = await seedAutomationLink({ orgId: O1 },
      { items: [{ name: 'One', sortOrder: 0 }, { name: 'Two', sortOrder: 1 }] },
      [{ name: 'Two', sortOrder: 1 }, { name: 'One', sortOrder: 0 }, { name: 'Converted', sortOrder: 5, retired: true }]);
    const lPartnerWide = await seedAutomationLink({ partnerId: P }, { items: [{ name: 'Fleet' }] }, [{ name: 'Fleet', sortOrder: 0 }]);
    const lLonelyPartner = await seedAutomationLink({ partnerId: Q }, { items: [{ name: 'Lonely' }] }, [{ name: 'Lonely', sortOrder: 0 }]);
    const lAlreadyKeyed = await seedAutomationLink({ orgId: O1 },
      { items: [{ name: 'F1', itemKey: kept }, { name: 'F2' }] },
      [{ name: 'F1', sortOrder: 0 }, { name: 'F2', sortOrder: 1 }]);
    // Skipped: the mapping from mirror item to row is not certain.
    const lCountMismatch = await seedAutomationLink({ orgId: O1 },
      { items: [{ name: 'A' }, { name: 'B' }] }, [{ name: 'A', sortOrder: 0 }]);
    const lNameMismatch = await seedAutomationLink({ orgId: O1 }, { items: [{ name: 'Mirror' }] }, [{ name: 'Row', sortOrder: 0 }]);
    const lTie = await seedAutomationLink({ orgId: O1 },
      { items: [{ name: 'Dup', sortOrder: 0 }, { name: 'Dup', sortOrder: 0 }] },
      [{ name: 'Dup', sortOrder: 0 }, { name: 'Dup', sortOrder: 0 }]);
    const lOutOfOrder = await seedAutomationLink({ orgId: O1 },
      { items: [{ name: 'Second', sortOrder: 1 }, { name: 'First', sortOrder: 0 }] },
      [{ name: 'Second', sortOrder: 1 }, { name: 'First', sortOrder: 0 }]);
    // Not a candidate: an automation link with no mirror items.
    const lNoMirror = await seedAutomationLink({ orgId: O1 }, null, [{ name: 'Rows only', sortOrder: 0 }]);
    const all = [lOrg, lPartnerWide, lLonelyPartner, lAlreadyKeyed, lCountMismatch, lNameMismatch, lTie, lOutOfOrder, lNoMirror];

    await replayBackfill(all, 1, ([run]) => {
      const { counts, state } = run!;
      expect(counts).toEqual({ keyed: 14, mirrored: 4, skipped: 4 });

      // Every row has a key, retired rows included, and no two share one.
      const keys = [...state.values()].flatMap((s) => s.rows.map((r) => r.key));
      expect(keys).toHaveLength(14);
      for (const key of keys) expect(key).toMatch(UUID);
      expect(new Set(keys).size).toBe(14);

      // Mirror item i carries live row i's key; the retired row is not mirrored.
      const org = state.get(lOrg)!;
      const live = org.rows.filter((r) => !r.retired);
      expect(org.mirror).toEqual([
        { name: 'One', sortOrder: 0, itemKey: live[0]!.key },
        { name: 'Two', sortOrder: 1, itemKey: live[1]!.key },
      ]);
      expect(live.map((r) => r.name)).toEqual(['One', 'Two']);
      for (const id of [lPartnerWide, lLonelyPartner]) {
        const s = state.get(id)!;
        expect(s.mirror).toEqual([{ name: s.rows[0]!.name, itemKey: s.rows[0]!.key }]);
      }
      // A mapped link's mirror takes its rows' keys, even over a key the mirror
      // already carried, so mirror and rows never disagree.
      const keyed = state.get(lAlreadyKeyed)!;
      expect(keyed.mirror).toEqual([
        { name: 'F1', itemKey: keyed.rows[0]!.key },
        { name: 'F2', itemKey: keyed.rows[1]!.key },
      ]);
      expect(keyed.rows[0]!.key).not.toBe(kept);

      // Skipped links are left exactly as they were.
      expect(state.get(lCountMismatch)!.mirror).toEqual([{ name: 'A' }, { name: 'B' }]);
      expect(state.get(lNameMismatch)!.mirror).toEqual([{ name: 'Mirror' }]);
      expect(state.get(lTie)!.mirror).toEqual([{ name: 'Dup', sortOrder: 0 }, { name: 'Dup', sortOrder: 0 }]);
      expect(state.get(lOutOfOrder)!.mirror).toEqual([{ name: 'Second', sortOrder: 1 }, { name: 'First', sortOrder: 0 }]);
      expect(state.get(lNoMirror)!.mirror).toBeNull();
    });
  });

  runDb('re-running is a no-op', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const lOrg = await seedAutomationLink({ orgId: O1 },
      { items: [{ name: 'One' }, { name: 'Two' }] },
      [{ name: 'One', sortOrder: 0 }, { name: 'Two', sortOrder: 1 }, { name: 'Old', sortOrder: 2, retired: true }]);
    const lPartnerWide = await seedAutomationLink({ partnerId: P }, { items: [{ name: 'Fleet' }] }, [{ name: 'Fleet', sortOrder: 0 }]);
    const lSkipped = await seedAutomationLink({ orgId: O1 }, { items: [{ name: 'Mirror' }] }, [{ name: 'Row', sortOrder: 0 }]);

    await replayBackfill([lOrg, lPartnerWide, lSkipped], 2, ([first, second]) => {
      expect(first!.counts).toEqual({ keyed: 5, mirrored: 2, skipped: 1 });
      expect(second!.counts).toEqual({ keyed: 0, mirrored: 0, skipped: 1 });
      expect(second!.state).toEqual(first!.state);
    });

    // The rolled-back replay left the column as the migration made it.
    const [column] = await getTestDb().execute(sql`
      SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'config_policy_automations' AND column_name = 'item_key'`,
    ) as unknown as Array<{ is_nullable: string; column_default: string | null }>;
    expect(column).toEqual({ is_nullable: 'NO', column_default: 'gen_random_uuid()' });
  });

  runDb('the partner export projection carries itemKey', async () => {
    const P = (await createPartner())!.id;
    const O1 = (await createOrganization({ partnerId: P }))!.id;
    const linkId = await seedAutomationLink({ orgId: O1 }, { items: [{ name: 'One' }, { name: 'Two' }] },
      [{ name: 'One', sortOrder: 0 }, { name: 'Two', sortOrder: 1 }]);
    const rows = await getTestDb()
      .select({ name: configPolicyAutomations.name, itemKey: configPolicyAutomations.itemKey })
      .from(configPolicyAutomations)
      .where(inArray(configPolicyAutomations.featureLinkId, [linkId]))
      .orderBy(asc(configPolicyAutomations.sortOrder));
    expect(rows).toHaveLength(2);

    const [link] = await getTestDb()
      .select({ inline: configPolicyFeatureLinks.inlineSettings })
      .from(configPolicyFeatureLinks)
      .where(eq(configPolicyFeatureLinks.id, linkId));
    const [projected] = await getTestDb().execute(sql`
      SELECT public.breeze_partner_export_effective_policy_settings(
        ${linkId}::uuid, 'automation', ${JSON.stringify(link!.inline)}::jsonb
      ) AS settings`,
    ) as unknown as Array<{ settings: { items: Item[] } }>;
    expect(projected!.settings.items.map((i) => ({ name: i.name, itemKey: i.itemKey }))).toEqual(
      rows.map((r) => ({ name: r.name, itemKey: r.itemKey })),
    );
  });
});
