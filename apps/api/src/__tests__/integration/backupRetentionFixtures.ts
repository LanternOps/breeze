/**
 * Fixtures for the retention tests that work with backup selections: a tenant
 * with one device and destination, backup policies with a profile, and
 * snapshots recorded as a run of such a policy leaves them.
 */
import { randomUUID } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import {
  backupConfigs, backupJobs, backupProfiles, backupSnapshots, configPolicyAssignments, configPolicyBackupSettings,
  configPolicyFeatureLinks, configurationPolicies, devices, organizations, partners, sites,
} from '../../db/schema';
import { getTestDb } from './setup';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

type Job = typeof backupJobs.$inferInsert;
type Snapshot = typeof backupSnapshots.$inferInsert;
export type RetentionTenant = { partnerId: string; orgId: string; siteId: string; deviceId: string; configId: string };

export async function seedRetentionTenant(): Promise<RetentionTenant> {
  const db = getTestDb();
  const u = randomUUID();
  const [partner] = await db.insert(partners).values({ name: `P ${u}`, slug: `p-${u}`, type: 'msp', plan: 'pro', status: 'active' }).returning();
  const [org] = await db.insert(organizations).values({
    partnerId: partner!.id, name: `O ${u}`, slug: `o-${u}`, type: 'customer', status: 'active', currencyCode: 'USD',
  }).returning();
  const [site] = await db.insert(sites).values({ orgId: org!.id, name: `S ${u}` }).returning();
  const tenant = { partnerId: partner!.id, orgId: org!.id, siteId: site!.id };
  return { ...tenant, deviceId: await addDevice(tenant), configId: await addDestination(tenant) };
}

export async function addDevice(t: Pick<RetentionTenant, 'orgId' | 'siteId'>, extra: Partial<typeof devices.$inferInsert> = {}) {
  const u = randomUUID();
  const [device] = await getTestDb().insert(devices).values({
    orgId: t.orgId, siteId: t.siteId, agentId: `agent-${u}`, hostname: `host-${u}`, osType: 'windows', osVersion: '11',
    architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online', ...extra,
  }).returning();
  return device!.id;
}

export async function addDestination(t: Pick<RetentionTenant, 'orgId'>, extra: Partial<typeof backupConfigs.$inferInsert> = {}) {
  const u = randomUUID();
  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId: t.orgId, name: `C ${u}`, type: 'file', provider: 'local', providerConfig: { path: `/tmp/${u}` }, ...extra,
  }).returning();
  return config!.id;
}

export const FILES = { file: { enabled: true, paths: ['C:\\data'] } };
export const SQL_SERVER = { mssql: { enabled: true, backupType: 'full' } };
export const HYPER_V = { hyperv: { enabled: true } };

type PolicyOptions = {
  /** A profile's selections; null for a custom selection without a profile. */
  selections?: Record<string, unknown> | null;
  settings?: Partial<typeof configPolicyBackupSettings.$inferInsert>;
  retention?: Record<string, unknown>;
  status?: 'active' | 'inactive' | 'archived';
  /** Default: assigned to the tenant's device. */
  assign?: { level: 'device' | 'site' | 'organization' | 'partner'; targetId: string } | null;
  partnerWide?: boolean;
  destination?: string | null;
};

export async function addBackupPolicy(t: RetentionTenant, options: PolicyOptions = {}) {
  const db = getTestDb();
  const owner = options.partnerWide ? { partnerId: t.partnerId } : { orgId: t.orgId };
  const selections = options.selections === undefined ? FILES : options.selections;
  const [profile] = selections
    ? await db.insert(backupProfiles).values({ ...owner, name: `Profile ${randomUUID()}`, selections }).returning()
    : [];
  const [policy] = await db.insert(configurationPolicies)
    .values({ ...owner, name: `Policy ${randomUUID()}`, status: options.status ?? 'active' }).returning();
  // In one transaction: a deferred constraint compares the link with its settings.
  const link = await db.transaction(async tx => {
    const [row] = await tx.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'backup', featurePolicyId: profile?.id ?? null }).returning();
    await tx.insert(configPolicyBackupSettings).values({
      ...owner, featureLinkId: row!.id, backupProfileId: profile?.id ?? null, retention: options.retention ?? {},
      destinationConfigId: options.destination === undefined ? t.configId : options.destination, ...options.settings,
    });
    return row!;
  });
  if (options.assign !== null) {
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device', targetId: t.deviceId, ...options.assign });
  }
  return { policyId: policy!.id, linkId: link.id, profileId: profile?.id ?? null };
}

export const sqlDatabase = (database: string, subtype = 'full', instance = 'MSSQLSERVER') => ({
  backupKind: 'mssql_database', instance, instanceName: instance, database, databaseName: database, backupSubtype: subtype, mssqlBackupType: subtype,
});
export const virtualMachine = (vmName: string, backupKind = 'hyperv_export') => ({ backupKind, vmName });

export type SnapshotOptions = {
  ageDays: number;
  /** Past its expiry (true), inside its retention (false), or without an expiry (null). */
  expired: boolean | null;
  status?: Job['status'];
  link?: string | null;
  mode?: Job['backupMode'];
  metadata?: Record<string, unknown>;
  job?: Partial<Job>;
  snapshot?: Partial<Snapshot>;
};

/** Records one backup under a name that `namesLeft` reads back. */
export async function addSnapshot(t: Pick<RetentionTenant, 'orgId' | 'deviceId' | 'configId'>, name: string, o: SnapshotOptions) {
  const db = getTestDb();
  const at = new Date(Date.now() - o.ageDays * DAY);
  const kind = o.metadata?.backupKind;
  const backupType = kind === 'mssql_database' ? 'database' as const : kind ? 'application' as const : 'file' as const;
  const [job] = await db.insert(backupJobs).values({
    orgId: t.orgId, configId: t.configId, deviceId: t.deviceId, status: o.status ?? 'completed', startedAt: at, completedAt: at,
    createdAt: at, featureLinkId: o.link ?? null, backupMode: o.mode === undefined ? 'file' : o.mode, backupType, ...o.job,
  }).returning();
  const [row] = await db.insert(backupSnapshots).values({
    orgId: t.orgId, jobId: job!.id, deviceId: t.deviceId, configId: t.configId, snapshotId: `${name}--${randomUUID()}`,
    storageIdentity: `local::/tmp/${t.configId}`, timestamp: at, backupType, metadata: o.metadata ?? {},
    expiresAt: o.expired === null ? null : new Date(Date.now() + (o.expired ? -1 : 1) * DAY), ...o.snapshot,
  }).returning();
  return row!;
}

export const nameOf = (snapshotId: string) => snapshotId.split('--')[0]!;

/** The names of the device's snapshots that are still there, newest first. */
export async function namesLeft(deviceId: string): Promise<string[]> {
  const rows = await getTestDb().select({ id: backupSnapshots.snapshotId }).from(backupSnapshots)
    .where(eq(backupSnapshots.deviceId, deviceId)).orderBy(desc(backupSnapshots.timestamp), desc(backupSnapshots.id));
  return rows.map(row => nameOf(row.id));
}

/** Moves every date of the organization's snapshots into the past, as if the days had gone by. */
export async function daysLater(orgId: string, days: number) {
  await getTestDb().execute(sql`update backup_snapshots set timestamp = timestamp - make_interval(days => ${days}::int),
    expires_at = expires_at - make_interval(days => ${days}::int), immutable_until = immutable_until - make_interval(days => ${days}::int),
    capture_ended_at = capture_ended_at - make_interval(days => ${days}::int) where org_id = ${orgId}`);
}
