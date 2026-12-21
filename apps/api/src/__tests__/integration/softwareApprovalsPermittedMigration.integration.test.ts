/**
 * Live-Postgres proof for 2027-02-25-140000-software-approvals-permitted.sql
 * (#7947 W4, owner ruling Q1 = B).
 *
 * setup.ts has already applied the migration to an empty database, so its
 * data step never met a row there. This suite seeds rules written before W1
 * and replays the file:
 *   - first and second run as a dedicated NOSUPERUSER NOBYPASSRLS role with
 *     only SELECT and UPDATE on software_policies, so FORCE RLS applies and a
 *     missing system-scope election would match zero rows here as it would in
 *     production;
 *   - a third run through `replayMigration`, the path other suites use.
 *
 * Run:
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/softwareApprovalsPermittedMigration.integration.test.ts
 */
import './setup';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configPolicyFeatureLinks, configurationPolicies, softwarePolicies } from '../../db/schema';
import { createOrganization, createPartner } from './db-utils';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

const MIGRATION_NAME = '2027-02-25-140000-software-approvals-permitted.sql';
const MIGRATION_FILE = join(__dirname, '../../../migrations', MIGRATION_NAME);
const MIGRATOR = 'breeze_test_software_approvals_permitted_migrator';

const runDb = it.runIf(!!process.env.DATABASE_URL);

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
    await admin.unsafe(`
      GRANT USAGE ON SCHEMA public TO ${MIGRATOR};
      GRANT SELECT, UPDATE ON public.software_policies TO ${MIGRATOR};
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

type Counts = { policies?: number; rules?: number };

function parseNotices(notices: string[]): Counts {
  const out: Counts = {};
  for (const n of notices) {
    const m = /^software_approvals_permitted policies=(\d+) rules=(\d+)$/.exec(n);
    if (m) {
      out.policies = Number(m[1]);
      out.rules = Number(m[2]);
    }
  }
  return out;
}

type Owner = { orgId?: string; partnerId?: string };

async function seedPolicy(
  owner: Owner,
  name: string,
  mode: 'allowlist' | 'blocklist' | 'audit',
  rules: unknown,
  extra: { managedByLinkId?: string; isActive?: boolean } = {},
): Promise<string> {
  const [row] = await (getTestDb() as any)
    .insert(softwarePolicies)
    .values({
      orgId: owner.orgId ?? null,
      partnerId: owner.partnerId ?? null,
      name,
      mode,
      rules,
      ...extra,
    })
    .returning({ id: softwarePolicies.id });
  return row.id;
}

async function readPolicies(ids: string[]) {
  const rows = await getTestDb()
    .select({
      id: softwarePolicies.id,
      rules: softwarePolicies.rules,
      approvalGeneration: softwarePolicies.approvalGeneration,
      updatedAt: softwarePolicies.updatedAt,
    })
    .from(softwarePolicies)
    .where(inArray(softwarePolicies.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

async function runFileAsMigrator(): Promise<Counts> {
  const text = readFileSync(MIGRATION_FILE, 'utf8');
  const notices: string[] = [];
  const client = postgres(process.env.DATABASE_URL!, {
    max: 1,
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
      await tx.unsafe(text);
    });
  } finally {
    await client.end();
  }
  return parseNotices(notices);
}

describe('2027-02-25-140000 software approvals permitted migration (#7947 W4)', () => {
  runDb('marks only name/vendor rules of org Default Allowlists as permitted, bumps only changed policies, and re-runs as a no-op', async () => {
    const partner = (await createPartner())!;
    const orgA = (await createOrganization({ partnerId: partner.id }))!.id;
    const orgB = (await createOrganization({ partnerId: partner.id }))!.id;
    const catalogId = randomUUID();

    // The list Approve writes to. Mixed rules: two of Approve's shape convert,
    // everything else keeps its exact JSON and its position.
    const mixed = await seedPolicy({ orgId: orgA }, 'Default Allowlist', 'allowlist', {
      software: [
        { name: 'Zoom', vendor: 'Zoom Video Communications' },
        { name: 'Chrome', minVersion: '120.0' },
        { name: '7-Zip' },
        { name: 'Pinned', maxVersion: '2.0' },
        { name: 'Catalog app', catalogId },
        { name: 'Reasoned', vendor: 'Acme', reason: 'Line of business' },
        { name: 'Already', permittedOnly: true },
        { name: 'Required on purpose', permittedOnly: false },
        { name: 'Literal*', literalName: true },
        // A pattern written before W1 is converted and keeps matching as a
        // pattern: no literalName is added.
        { name: 'Adobe *' },
        // No string name: never Approve's shape.
        { vendor: 'Only vendor' },
        { name: 123 },
        // Elements that are not objects pass through untouched.
        'not-an-object',
        null,
        42,
        [],
      ],
      allowUnknown: false,
      executable: [{ name: 'tool.exe', sha256: 'abc' }],
    });
    // Second org, inactive list: Approve finds it regardless of is_active.
    const inactive = await seedPolicy({ orgId: orgB }, 'Default Allowlist', 'allowlist', {
      software: [{ name: 'Slack', vendor: 'Slack Technologies' }],
      allowUnknown: false,
    }, { isActive: false });
    // A Default Allowlist with nothing to convert: no bump, no updated_at change.
    const nothingToDo = await seedPolicy({ orgId: orgB }, 'Default Allowlist', 'allowlist', {
      software: [{ name: 'Office', catalogId }, { name: 'Teams', permittedOnly: true }],
      allowUnknown: false,
    });
    // Out of scope of the predicate, each with a rule of Approve's shape.
    const [configPolicy] = await (getTestDb() as any)
      .insert(configurationPolicies)
      .values({ orgId: orgA, name: 'Security agents' })
      .returning({ id: configurationPolicies.id });
    const [link] = await (getTestDb() as any)
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: configPolicy.id, featureType: 'security_agents', inlineSettings: {} })
      .returning({ id: configPolicyFeatureLinks.id });
    const generated = await seedPolicy({ orgId: orgA }, 'Default Allowlist', 'allowlist', {
      software: [{ name: 'Agent', vendor: 'Vendor' }],
      allowUnknown: true,
    }, { managedByLinkId: link.id });
    const otherName = await seedPolicy({ orgId: orgA }, 'Approved apps', 'allowlist', {
      software: [{ name: 'Zoom' }],
    });
    const lowerName = await seedPolicy({ orgId: orgA }, 'default allowlist', 'allowlist', {
      software: [{ name: 'Zoom' }],
    });
    const blocklistMode = await seedPolicy({ orgId: orgA }, 'Default Allowlist', 'blocklist', {
      software: [{ name: 'Zoom' }],
    });
    const auditMode = await seedPolicy({ orgId: orgA }, 'Default Allowlist', 'audit', {
      software: [{ name: 'Zoom' }],
    });
    const blocklist = await seedPolicy({ orgId: orgA }, 'Default Blocklist', 'blocklist', {
      software: [{ name: 'Games' }],
    });
    const partnerWide = await seedPolicy({ partnerId: partner.id }, 'Default Allowlist', 'allowlist', {
      software: [{ name: 'Zoom' }],
    });
    // Malformed documents must not crash the scan.
    const noSoftware = await seedPolicy({ orgId: orgB }, 'Default Allowlist', 'allowlist', { allowUnknown: true });
    const softwareObject = await seedPolicy({ orgId: orgB }, 'Default Allowlist', 'allowlist', {
      software: { name: 'Zoom' },
    });
    const emptySoftware = await seedPolicy({ orgId: orgB }, 'Default Allowlist', 'allowlist', { software: [] });

    const untouched = [
      nothingToDo, generated, otherName, lowerName, blocklistMode, auditMode, blocklist, partnerWide,
      noSoftware, softwareObject, emptySoftware,
    ];
    const allIds = [mixed, inactive, ...untouched];
    const before = await readPolicies(allIds);

    const first = await runFileAsMigrator();
    expect(first).toEqual({ policies: 2, rules: 4 });

    const afterFirst = await readPolicies(allIds);
    expect(afterFirst.get(mixed)!.rules).toEqual({
      software: [
        { name: 'Zoom', vendor: 'Zoom Video Communications', permittedOnly: true },
        { name: 'Chrome', minVersion: '120.0' },
        { name: '7-Zip', permittedOnly: true },
        { name: 'Pinned', maxVersion: '2.0' },
        { name: 'Catalog app', catalogId },
        { name: 'Reasoned', vendor: 'Acme', reason: 'Line of business' },
        { name: 'Already', permittedOnly: true },
        { name: 'Required on purpose', permittedOnly: false },
        { name: 'Literal*', literalName: true },
        { name: 'Adobe *', permittedOnly: true },
        { vendor: 'Only vendor' },
        { name: 123 },
        'not-an-object',
        null,
        42,
        [],
      ],
      allowUnknown: false,
      executable: [{ name: 'tool.exe', sha256: 'abc' }],
    });
    expect(afterFirst.get(inactive)!.rules).toEqual({
      software: [{ name: 'Slack', vendor: 'Slack Technologies', permittedOnly: true }],
      allowUnknown: false,
    });
    for (const id of [mixed, inactive]) {
      expect(afterFirst.get(id)!.approvalGeneration).toBe(before.get(id)!.approvalGeneration + 1);
      expect(afterFirst.get(id)!.updatedAt.getTime()).toBeGreaterThan(before.get(id)!.updatedAt.getTime());
    }
    for (const id of untouched) {
      expect(afterFirst.get(id), id).toEqual(before.get(id));
    }

    // Second run: nothing left to convert, nothing bumped.
    const second = await runFileAsMigrator();
    expect(second).toEqual({ policies: 0, rules: 0 });
    expect(await readPolicies(allIds)).toEqual(afterFirst);

    // The replay path other suites use is a no-op too.
    await replayMigration(MIGRATION_NAME);
    expect(await readPolicies(allIds)).toEqual(afterFirst);
  });
});
