/**
 * What keeps a snapshot from retention beyond its own hold and immutability
 * flags, as the snapshot API reports it:
 *   - a legal hold in effect now for its device (a held backup policy its
 *     backups ran under, or a held configuration policy effective for it),
 *     resolved as retention resolves it;
 *   - being its device and configuration's last restore point that retention
 *     keeps past its expiry.
 *
 * Resolved on the request's own connection and transaction, under the
 * requester's row-level security, in a fixed number of statements however
 * many devices the list covers. A failure leaves the request's transaction
 * usable and the reason out of the response.
 *
 * Real Postgres; the code under test connects as the unprivileged app role.
 * Statements are counted with the postgres.js `debug` hook on that role's pool
 * (the one named `breeze-api`), as agentHotPathQueryBudget does.
 */
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { resolveRetentionBlockers, type RetentionBlockers } from '../../services/backupRetentionBlockers';
import { findPolicyBackupLegalHoldInContext } from '../../services/erasureBackupLegalHold';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));

vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function exec<T = Record<string, unknown>>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

function unique(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface Org {
  partnerId: string;
  orgId: string;
  siteId: string;
  configId: string;
}

async function seedOrg(): Promise<Org> {
  const u = unique();
  const [partner] = await exec<{ id: string }>(sql`
    INSERT INTO partners (name, slug, status, created_at, updated_at)
    VALUES (${`Blockers Partner ${u}`}, ${`blockers-partner-${u}`}, 'active', now(), now())
    RETURNING id
  `);
  const [org] = await exec<{ id: string }>(sql`
    INSERT INTO organizations (partner_id, name, slug, status, currency_code, created_at, updated_at)
    VALUES (${partner!.id}, ${`Blockers Org ${u}`}, ${`blockers-org-${u}`}, 'active', 'USD', now(), now())
    RETURNING id
  `);
  const [site] = await exec<{ id: string }>(sql`
    INSERT INTO sites (org_id, name) VALUES (${org!.id}, ${`Blockers Site ${u}`}) RETURNING id
  `);
  const [config] = await exec<{ id: string }>(sql`
    INSERT INTO backup_configs (org_id, name, type, provider, provider_config)
    VALUES (${org!.id}, ${`Blockers Config ${u}`}, 'file', 'local', ${JSON.stringify({ path: `/tmp/blockers-${u}` })}::jsonb)
    RETURNING id
  `);
  return { partnerId: partner!.id, orgId: org!.id, siteId: site!.id, configId: config!.id };
}

async function insertDevice(o: Org, opts: { siteId?: string; osType?: string; deviceRole?: string } = {}): Promise<string> {
  const u = unique();
  const [device] = await exec<{ id: string }>(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status, device_role)
    VALUES (${o.orgId}, ${opts.siteId ?? o.siteId}, ${`blockers-agent-${u}`}, ${`blockers-host-${u}`}, ${opts.osType ?? 'windows'}, '11',
            'x86_64', '0.0.0-test', 'online', ${opts.deviceRole ?? 'workstation'})
    RETURNING id
  `);
  return device!.id;
}

/** Runs `fn` as an organization user of `o` would: its own transaction, under row-level security. */
function asOrgUser<T>(o: Org, fn: () => Promise<T>): Promise<T> {
  const ctx: DbAccessContext = {
    scope: 'organization',
    orgId: o.orgId,
    accessibleOrgIds: [o.orgId],
    accessiblePartnerIds: [],
    userId: null,
    currentPartnerId: o.partnerId,
  };
  return withDbAccessContext(ctx, fn);
}

/** Blockers for the devices, resolved as the snapshot API resolves them; fails the test when unavailable. */
async function blockersFor(o: Org, deviceIds: string[]): Promise<RetentionBlockers> {
  const blockers = await asOrgUser(o, () => resolveRetentionBlockers(o.orgId, deviceIds));
  expect(blockers).not.toBeNull();
  return blockers!;
}

/**
 * Table scans on these tables counted for this connection and not yet flushed
 * to the cumulative statistics (one or more per statement that reads them).
 * The count can include earlier transactions on the same connection, so
 * compare two readings taken in one transaction.
 */
async function pendingScans(tables: string[]): Promise<number> {
  const rows = (await db.execute(sql`
    SELECT coalesce(sum(seq_scan + coalesce(idx_scan, 0)), 0)::int AS scans
      FROM pg_stat_xact_user_tables
     WHERE relname IN (${sql.join(tables.map((t) => sql`${t}`), sql`, `)})
  `)) as unknown as Array<{ scans: number }>;
  return Number(rows[0]?.scans ?? 0);
}

async function insertPolicyWithBackupSettings(
  owner: { orgId: string } | { partnerId: string },
  retention: Record<string, unknown>,
  status = 'active',
): Promise<string> {
  const orgId = 'orgId' in owner ? owner.orgId : null;
  const partnerId = 'partnerId' in owner ? owner.partnerId : null;
  const [policy] = await exec<{ id: string }>(sql`
    INSERT INTO configuration_policies (org_id, partner_id, name, status)
    VALUES (${orgId}, ${partnerId}, ${`Policy ${unique()}`}, ${status}) RETURNING id
  `);
  const [link] = await exec<{ id: string }>(sql`
    INSERT INTO config_policy_feature_links (config_policy_id, feature_type) VALUES (${policy!.id}, 'backup') RETURNING id
  `);
  await exec(sql`
    INSERT INTO config_policy_backup_settings (feature_link_id, org_id, partner_id, retention)
    VALUES (${link!.id}, ${orgId}, ${partnerId}, ${JSON.stringify(retention)}::jsonb)
  `);
  return policy!.id;
}

async function assign(
  policyId: string,
  level: string,
  targetId: string,
  filters: { roleFilter?: string[]; osFilter?: string[] } = {},
): Promise<void> {
  await exec(sql`
    INSERT INTO config_policy_assignments (config_policy_id, level, target_id, role_filter, os_filter)
    VALUES (${policyId}, ${level}, ${targetId},
            ${filters.roleFilter ? sql`ARRAY[${sql.join(filters.roleFilter.map((r) => sql`${r}`), sql`, `)}]::varchar[]` : sql`NULL`},
            ${filters.osFilter ? sql`ARRAY[${sql.join(filters.osFilter.map((r) => sql`${r}`), sql`, `)}]::varchar[]` : sql`NULL`})
  `);
}

async function insertSnapshot(
  o: Org,
  deviceId: string,
  opts: { ageMs: number; expiresInMs: number | null; integrityStatus?: string; policyId?: string | null },
): Promise<string> {
  const ts = new Date(Date.now() - opts.ageMs).toISOString();
  const [job] = await exec<{ id: string }>(sql`
    INSERT INTO backup_jobs (org_id, config_id, device_id, status, started_at, completed_at, policy_id)
    VALUES (${o.orgId}, ${o.configId}, ${deviceId}, 'completed', ${ts}::timestamptz, ${ts}::timestamptz, ${opts.policyId ?? null})
    RETURNING id
  `);
  const expiresAt = opts.expiresInMs === null ? null : new Date(Date.now() + opts.expiresInMs).toISOString();
  const [row] = await exec<{ id: string }>(sql`
    INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, backup_type, storage_identity,
                                  timestamp, expires_at, integrity_status, legal_hold)
    VALUES (${o.orgId}, ${job!.id}, ${deviceId}, ${o.configId}, ${`blk-${unique()}`}, 'file', ${`local::/tmp/blk-${unique()}`},
            (${ts}::timestamptz AT TIME ZONE 'UTC'), (${expiresAt}::timestamptz AT TIME ZONE 'UTC'),
            ${opts.integrityStatus ?? 'unattested_legacy'}, false)
    RETURNING id
  `);
  return row!.id;
}

async function holdDeviceByConfigurationPolicy(o: Org, deviceId: string): Promise<void> {
  const [policy] = await exec<{ id: string }>(sql`
    INSERT INTO configuration_policies (org_id, name, status) VALUES (${o.orgId}, ${`Held ${unique()}`}, 'active') RETURNING id
  `);
  const [link] = await exec<{ id: string }>(sql`
    INSERT INTO config_policy_feature_links (config_policy_id, feature_type) VALUES (${policy!.id}, 'backup') RETURNING id
  `);
  await exec(sql`
    INSERT INTO config_policy_backup_settings (feature_link_id, org_id, retention)
    VALUES (${link!.id}, ${o.orgId}, ${JSON.stringify({ legalHold: true })}::jsonb)
  `);
  await exec(sql`
    INSERT INTO config_policy_assignments (config_policy_id, level, target_id) VALUES (${policy!.id}, 'device', ${deviceId})
  `);
}

async function heldBackupPolicy(o: Org): Promise<string> {
  const [row] = await exec<{ id: string }>(sql`
    INSERT INTO backup_policies (org_id, config_id, name, schedule, retention, targets, legal_hold, legal_hold_reason)
    VALUES (${o.orgId}, ${o.configId}, ${`policy-${unique()}`}, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, true, 'records request')
    RETURNING id
  `);
  return row!.id;
}

describe('retention blockers reported by the snapshot API', () => {
  runDb('nothing held and every device backing up: no blocker', async () => {
    const o = await seedOrg();
    const a = await insertDevice(o);
    await insertSnapshot(o, a, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS });
    await insertSnapshot(o, a, { ageMs: 2 * DAY_MS, expiresInMs: -1 * DAY_MS });

    const blockers = await blockersFor(o, [a]);

    expect([...blockers.policyHeldDeviceIds]).toEqual([]);
    expect([...blockers.keptRestorePointIds]).toEqual([]);
  });

  runDb('a configuration-policy hold for one device marks that device only', async () => {
    const o = await seedOrg();
    const held = await insertDevice(o);
    const other = await insertDevice(o);
    await holdDeviceByConfigurationPolicy(o, held);

    const blockers = await blockersFor(o, [held, other]);

    expect([...blockers.policyHeldDeviceIds]).toEqual([held]);
  });

  runDb('a held backup policy marks the devices whose backups ran under it', async () => {
    const o = await seedOrg();
    const ranUnder = await insertDevice(o);
    const other = await insertDevice(o);
    const policyId = await heldBackupPolicy(o);
    await insertSnapshot(o, ranUnder, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS, policyId });
    await insertSnapshot(o, other, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS });

    const blockers = await blockersFor(o, [ranUnder, other]);

    expect([...blockers.policyHeldDeviceIds]).toEqual([ranUnder]);
  });

  runDb('the restore point kept past its expiry is reported; a live one is not', async () => {
    const o = await seedOrg();
    const stopped = await insertDevice(o);
    const failing = await insertDevice(o);
    const live = await insertDevice(o);
    const keptStopped = await insertSnapshot(o, stopped, { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS });
    await insertSnapshot(o, stopped, { ageMs: 41 * DAY_MS, expiresInMs: -11 * DAY_MS });
    await insertSnapshot(o, failing, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS, integrityStatus: 'attestation_failed' });
    const keptFailing = await insertSnapshot(o, failing, { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS });
    await insertSnapshot(o, live, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS });
    await insertSnapshot(o, live, { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS });

    const blockers = await blockersFor(o, [stopped, failing, live]);

    expect([...blockers.keptRestorePointIds].sort()).toEqual([keptStopped, keptFailing].sort());
  });

  runDb('only the listed devices are resolved', async () => {
    const o = await seedOrg();
    const listed = await insertDevice(o);
    const unlisted = await insertDevice(o);
    await holdDeviceByConfigurationPolicy(o, unlisted);
    await insertSnapshot(o, unlisted, { ageMs: 40 * DAY_MS, expiresInMs: -10 * DAY_MS });

    const blockers = await blockersFor(o, [listed]);

    expect([...blockers.policyHeldDeviceIds]).toEqual([]);
    expect([...blockers.keptRestorePointIds]).toEqual([]);
    expect([...(await blockersFor(o, [])).policyHeldDeviceIds]).toEqual([]);
  });
});

describe('policy holds for many devices resolve in one pass', () => {
  runDb('every assignment shape gives the same held devices as resolving each device on its own', async () => {
    const o = await seedOrg();
    const [site2] = await exec<{ id: string }>(sql`INSERT INTO sites (org_id, name) VALUES (${o.orgId}, ${`Site 2 ${unique()}`}) RETURNING id`);
    const held = { orgId: o.orgId };
    const devices = {
      byDevice: await insertDevice(o),
      byGroup: await insertDevice(o),
      bySite: await insertDevice(o, { siteId: site2!.id }),
      byOsFilter: await insertDevice(o, { osType: 'macos' }),
      osFilteredOut: await insertDevice(o),
      byPartnerWideRole: await insertDevice(o, { deviceRole: 'server' }),
      inactivePolicy: await insertDevice(o),
      unheldPolicy: await insertDevice(o),
      byBackupPolicy: await insertDevice(o),
      nothing: await insertDevice(o),
    };
    await assign(await insertPolicyWithBackupSettings(held, { legalHold: true }), 'device', devices.byDevice);
    const [group] = await exec<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type) VALUES (${o.orgId}, ${o.siteId}, ${`Group ${unique()}`}, 'static') RETURNING id
    `);
    await exec(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id) VALUES (${devices.byGroup}, ${group!.id}, ${o.orgId})`);
    await assign(await insertPolicyWithBackupSettings(held, { legalHold: true }), 'device_group', group!.id);
    await assign(await insertPolicyWithBackupSettings(held, { legalHold: true }), 'site', site2!.id);
    await assign(await insertPolicyWithBackupSettings(held, { legalHold: true }), 'organization', o.orgId, { osFilter: ['macos'] });
    await assign(
      await insertPolicyWithBackupSettings({ partnerId: o.partnerId }, { legalHold: true }),
      'partner', o.partnerId, { roleFilter: ['server'] },
    );
    await assign(await insertPolicyWithBackupSettings(held, { legalHold: true }, 'inactive'), 'device', devices.inactivePolicy);
    await assign(await insertPolicyWithBackupSettings(held, { legalHold: false, maxVersions: 3 }), 'device', devices.unheldPolicy);
    const policyId = await heldBackupPolicy(o);
    await insertSnapshot(o, devices.byBackupPolicy, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS, policyId });

    const all = Object.values(devices);
    const blockers = await blockersFor(o, all);

    const oneByOne = new Set<string>();
    for (const deviceId of all) {
      const source = await withSystemDbAccessContext(() => findPolicyBackupLegalHoldInContext(o.orgId, { deviceId }));
      if (source) oneByOne.add(deviceId);
    }
    const expected = [devices.byDevice, devices.byGroup, devices.bySite, devices.byOsFilter, devices.byPartnerWideRole, devices.byBackupPolicy];
    expect([...oneByOne].sort()).toEqual([...expected].sort());
    expect([...blockers.policyHeldDeviceIds].sort()).toEqual([...expected].sort());
  });

  runDb('resolving holds for many devices takes as many statements as for two', async () => {
    const o = await seedOrg();
    const deviceIds: string[] = [];
    for (let i = 0; i < 40; i++) deviceIds.push(await insertDevice(o));
    // One held configuration policy in the org, so the hold is resolved per
    // device and not skipped by the org-wide pre-check.
    await assign(await insertPolicyWithBackupSettings({ orgId: o.orgId }, { legalHold: true }), 'device', deviceIds[0]!);

    // Count the statements sent, not table scans: a scan counter counts plan
    // loops, so it moves with the planner's join choice (#14003). Bind lists
    // are collapsed so that only their length may differ between the two.
    const measure = (ids: string[]) => asOrgUser(o, async () => {
      recorder.statements.length = 0;
      recorder.recording = true;
      try {
        const blockers = await resolveRetentionBlockers(o.orgId, ids);
        const statements = recorder.statements.map((q) => q.replace(/\$\d+(::uuid)?(, \$\d+(::uuid)?)*/g, '$n'));
        return { blockers, statements };
      } finally {
        recorder.recording = false;
      }
    });
    const few = await measure(deviceIds.slice(0, 2));
    const many = await measure(deviceIds);

    expect([...(few.blockers?.policyHeldDeviceIds ?? [])]).toEqual([deviceIds[0]]);
    expect([...(many.blockers?.policyHeldDeviceIds ?? [])]).toEqual([deviceIds[0]]);
    // The per-device resolution ran, so its statements are among those compared.
    expect(few.statements.some((q) => q.includes('"config_policy_assignments"'))).toBe(true);
    expect(many.statements).toEqual(few.statements);
  });
});

describe('retention blockers are read on the request\'s own transaction', () => {
  runDb('the reads run in the request\'s transaction', async () => {
    const o = await seedOrg();
    const device = await insertDevice(o);
    await insertSnapshot(o, device, { ageMs: HOUR_MS, expiresInMs: 29 * DAY_MS });

    const tables = ['backup_snapshots', 'backup_jobs', 'backup_policies'];
    const scans = await asOrgUser(o, async () => {
      const before = await pendingScans(tables);
      await resolveRetentionBlockers(o.orgId, [device]);
      return (await pendingScans(tables)) - before;
    });

    expect(scans).toBeGreaterThan(0);
  });

  runDb('a failure gives no blockers, logs once, and leaves the request\'s transaction usable', async () => {
    const o = await seedOrg();
    const device = await insertDevice(o);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const outcome = await asOrgUser(o, async () => {
        // An organization id the database refuses to read: the read fails.
        const blockers = await resolveRetentionBlockers('not-an-organization-id', [device]);
        const [after] = (await db.execute(sql`SELECT 1 AS ok`)) as unknown as Array<{ ok: number }>;
        return { blockers, after: after?.ok };
      });

      expect(outcome).toEqual({ blockers: null, after: 1 });
      expect(errors.mock.calls.filter((call) => String(call[0]).includes('[backupRetentionBlockers]'))).toHaveLength(1);
    } finally {
      errors.mockRestore();
    }
  });
});
