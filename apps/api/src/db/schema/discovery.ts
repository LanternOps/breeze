import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  boolean,
  jsonb,
  pgEnum,
  integer,
  bigint,
  inet,
  real,
  doublePrecision,
  uniqueIndex,
  check,
  index
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { organizations, sites, partners } from './orgs';
import { users } from './users';
import { devices } from './devices';
import { alerts } from './alerts';
import type { DiscoveryJobError, NetworkBaselineScanSchedule, NetworkBaselineAlertSettings } from '@breeze/shared';

export const discoveredAssetTypeEnum = pgEnum('discovered_asset_type', [
  'workstation',
  'server',
  'printer',
  'router',
  'switch',
  'firewall',
  'access_point',
  'phone',
  'iot',
  'camera',
  'nas',
  'unknown',
  // #5213 — appended in this order deliberately: `ALTER TYPE … ADD VALUE`
  // without BEFORE/AFTER appends to the end of the pg enum, so the TS order
  // must match or drift detection reports a phantom difference.
  'website',
  'service'
]);

// #5213 — who wrote the row. `manual` rows are operator-entered and must never
// be relabelled by a scan or a UniFi enrichment pass.
export const discoveredAssetSourceEnum = pgEnum('discovered_asset_source', [
  'scan',
  'unifi',
  'manual'
]);


export const discoveredAssetApprovalStatusEnum = pgEnum('discovered_asset_approval_status', [
  'pending',
  'approved',
  'dismissed'
]);

export const discoveredAssetLinkSourceEnum = pgEnum('discovered_asset_link_source', [
  'manual',
  'auto',
  'agent_report'
]);

export const discoveredAssetTypeSourceEnum = pgEnum('discovered_asset_type_source', [
  'manual',
  'auto'
]);

// WHICH automatic classifier produced detected_asset_type. Orthogonal to
// type_source (which only records whether a human pinned the type). Declaration
// order here is NOT the precedence order — the rank lives in
// services/discoveredAssetClassification.ts, where a missing entry is a compile
// error. See that module before adding a member. (#3187)
export const discoveredAssetDetectionSourceEnum = pgEnum('discovered_asset_detection_source', [
  'vendor_oui',
  'agent_scan',
  'unifi_controller'
]);

export const discoveryJobStatusEnum = pgEnum('discovery_job_status', [
  'scheduled',
  'running',
  'completed',
  'failed',
  'cancelled'
]);

export const discoveryMethodEnum = pgEnum('discovery_method', [
  'arp',
  'ping',
  'port_scan',
  'snmp',
  'wmi',
  'ssh',
  'mdns',
  'netbios'
]);

export const discoveryProfiles = pgTable('discovery_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  enabled: boolean('enabled').notNull().default(true),
  subnets: text('subnets').array().notNull().default([]),
  excludeIps: text('exclude_ips').array().notNull().default([]),
  methods: discoveryMethodEnum('methods').array().notNull().default([]),
  portRanges: jsonb('port_ranges'),
  snmpCommunities: text('snmp_communities').array().default([]),
  snmpCredentials: jsonb('snmp_credentials'),
  schedule: jsonb('schedule'),
  deepScan: boolean('deep_scan').notNull().default(false),
  identifyOS: boolean('identify_os').notNull().default(false),
  resolveHostnames: boolean('resolve_hostnames').notNull().default(false),
  timeout: integer('timeout'),
  concurrency: integer('concurrency'),
  alertSettings: jsonb('alert_settings').$type<DiscoveryProfileAlertSettings>(),
  /**
   * #7969: optional pinned scan agent (devices.id). NULL = automatic selection
   * (online agent in the site, subnet-overlapping first). Set = only this device
   * runs the profile's scans; offline fails the job, never falls back.
   * Composite FK (pinned_device_id, org_id) -> devices(id, org_id)
   * ON DELETE SET NULL (pinned_device_id) lives in
   * migrations/2026-12-22-130000-discovery-profile-pinned-device.sql. Not named
   * `device_id` on purpose — see that migration.
   */
  pinnedDeviceId: uuid('pinned_device_id'),
  /**
   * Learned networks (#12369, spec §6): optional narrowing to one learned network. Composite FK
   * discovery_profiles_network_fk (network_id, org_id) -> learned_networks(id, org_id), NO ACTION (it blocks
   * deleting the network and is never set null, which would widen the profile), lives in
   * migrations/2027-01-29-100000-learned-networks.sql: importing learnedNetworks.ts here would be an import cycle.
   */
  networkId: uuid('network_id'),
  /** Whether saved SNMP secrets may go anywhere a site agent is ('unrestricted') or only behind granted fingerprints ('bound'). */
  snmpGrantMode: varchar('snmp_grant_mode', { length: 16 }).$type<'unrestricted' | 'bound'>().notNull().default('unrestricted'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => [
  uniqueIndex('discovery_profiles_id_org_id_uniq').on(table.id, table.orgId),
  index('discovery_profiles_network_idx').on(table.networkId).where(sql`network_id IS NOT NULL`),
  check('discovery_profiles_snmp_grant_mode_chk', sql`snmp_grant_mode IN ('unrestricted', 'bound')`),
]);

export const discoveryJobs = pgTable('discovery_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  profileId: uuid('profile_id').notNull().references(() => discoveryProfiles.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  agentId: varchar('agent_id', { length: 64 }),
  status: discoveryJobStatusEnum('status').notNull().default('scheduled'),
  scheduledAt: timestamp('scheduled_at'),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  hostsScanned: integer('hosts_scanned'),
  hostsDiscovered: integer('hosts_discovered'),
  newAssets: integer('new_assets'),
  errors: jsonb('errors').$type<DiscoveryJobError>(),
  // M2 D7 dispatch authorization snapshot (secret-free, bounded; see
  // services/topology/discoveryDispatch.ts). All three set together or none.
  topologyDispatch: jsonb('topology_dispatch').$type<Record<string, unknown>>(),
  topologyDeadlineAt: timestamp('topology_deadline_at', { withTimezone: true }),
  topologyConfigGeneration: varchar('topology_config_generation', { length: 64 }),
  // Learned networks (#12369, spec §6). network_id: the network the scan ran on (history). Composite FK
  // discovery_jobs_network_fk (network_id, org_id) -> learned_networks(id, org_id) ON DELETE SET NULL (network_id)
  // lives in migrations/2027-01-29-100000-learned-networks.sql. network_dispatch: the attempt record written
  // before the command leaves (secret-free, bounded). cross_network_asset_updates: the count of assets the scan
  // updated that were last seen on another network.
  networkId: uuid('network_id'),
  networkDispatch: jsonb('network_dispatch').$type<Record<string, unknown>>(),
  crossNetworkAssetUpdates: integer('cross_network_asset_updates'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => [
  index('discovery_jobs_network_idx').on(table.networkId).where(sql`network_id IS NOT NULL`),
  check('discovery_jobs_network_dispatch_chk', sql`network_dispatch IS NULL
  OR (jsonb_typeof(network_dispatch) = 'object' AND octet_length(network_dispatch::text) <= 16384)`),
  check('discovery_jobs_topology_dispatch_chk', sql`num_nonnulls(topology_dispatch, topology_deadline_at, topology_config_generation) IN (0, 3)
  AND (topology_dispatch IS NULL OR (jsonb_typeof(topology_dispatch) = 'object' AND octet_length(topology_dispatch::text) <= 65536))
  AND (topology_config_generation IS NULL OR topology_config_generation ~ '^[0-9a-f]{64}$')`),
]);

export const discoveredAssets = pgTable('discovered_assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  // NULLable since #5213: a website/DNS-only manual asset has no stable IP.
  // Uniqueness is now enforced by a PARTIAL index (see below), and two CHECK
  // constraints keep the old guarantee for scan/unifi rows
  // (discovered_assets_scan_requires_ip_chk, discovered_assets_manual_identity_chk).
  ipAddress: inet('ip_address'),
  macAddress: varchar('mac_address', { length: 17 }),
  hostname: varchar('hostname', { length: 255 }),
  label: varchar('label', { length: 255 }),
  netbiosName: varchar('netbios_name', { length: 255 }),
  assetType: discoveredAssetTypeEnum('asset_type').notNull().default('unknown'),
  approvalStatus: discoveredAssetApprovalStatusEnum('approval_status').notNull().default('pending'),
  isOnline: boolean('is_online').notNull().default(false),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: timestamp('approved_at'),
  dismissedBy: uuid('dismissed_by').references(() => users.id),
  dismissedAt: timestamp('dismissed_at'),
  manufacturer: varchar('manufacturer', { length: 255 }),
  model: varchar('model', { length: 255 }),
  openPorts: jsonb('open_ports'),
  osFingerprint: jsonb('os_fingerprint'),
  snmpData: jsonb('snmp_data'),
  responseTimeMs: real('response_time_ms'),
  linkedDeviceId: uuid('linked_device_id').references(() => devices.id),
  linkSource: discoveredAssetLinkSourceEnum('link_source'),
  // Durable unlink suppression (#3261) — set by manual unlink, cleared by a
  // subsequent manual link. See 2026-08-08-asset-link-suppression.sql for the
  // full rationale (without this, the auto-linker re-links the same MAC
  // match on the very next discovery scan).
  autoLinkSuppressedAt: timestamp('auto_link_suppressed_at', { withTimezone: true }),
  typeSource: discoveredAssetTypeSourceEnum('type_source').notNull().default('auto'),
  detectedAssetType: discoveredAssetTypeEnum('detected_asset_type'),
  // NULL = no classifier has ever had an opinion; ranks below every real source.
  detectedTypeSource: discoveredAssetDetectionSourceEnum('detected_type_source'),
  firstSeenAt: timestamp('first_seen_at').defaultNow().notNull(),
  lastSeenAt: timestamp('last_seen_at'),
  // W01 (spec §4.3) — WHEN the is_online verdict above was taken and by WHOM.
  // `is_online` / `last_seen_at` keep their existing meanings; these two exist
  // so services/assetReachability.ts can date and rank the scan/UniFi claim
  // against SNMP, network checks and probes instead of trusting it blind.
  statusObservedAt: timestamp('status_observed_at', { withTimezone: true }),
  statusSource: varchar('status_source', { length: 16 }).$type<'scan' | 'unifi'>(),
  // W01 (spec §5) — the manual "Check now" probe. last_probe_ref is the agent
  // command id the result handler compare-and-swaps against.
  lastProbeAt: timestamp('last_probe_at', { withTimezone: true }),
  lastProbeStatus: varchar('last_probe_status', { length: 12 }).$type<'pending' | 'ok' | 'failed'>(),
  lastProbeResponseMs: real('last_probe_response_ms'),
  lastProbeRef: varchar('last_probe_ref', { length: 80 }),
  lastJobId: uuid('last_job_id').references(() => discoveryJobs.id, { onDelete: 'set null' }),
  discoveryMethods: discoveryMethodEnum('discovery_methods').array().default([]),
  notes: text('notes'),
  tags: text('tags').array().default([]),
  // #5213 — who created the row. Insert-side only for every writer: a scan or a
  // UniFi enrichment pass must never relabel an existing (possibly manual) row.
  source: discoveredAssetSourceEnum('source').notNull().default('scan'),
  // Website/SaaS endpoint for asset_type website|service — the identity of an
  // IP-less asset.
  url: text('url'),
  // Learned networks (#12369, spec §6): the network of the last guarded scan that saw the asset (history).
  // Composite FK discovered_assets_last_network_fk (last_network_id, org_id) -> learned_networks(id, org_id)
  // ON DELETE SET NULL (last_network_id) lives in migrations/2027-01-29-100000-learned-networks.sql. Not partner-export
  // material: that migration adds it to breeze_partner_export_site_child_update()'s excluded list.
  lastNetworkId: uuid('last_network_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  // PARTIAL as of #5213 — many IP-less manual rows may coexist in one org, but a
  // non-NULL IP is still unique per org. Every upsert onto this index must
  // repeat the predicate via `targetWhere`, or Postgres cannot infer it (42P10).
  idOrgUnique: uniqueIndex('discovered_assets_id_org_id_uniq').on(table.id, table.orgId),
  idOrgSiteUnique: uniqueIndex('discovered_assets_id_org_id_site_id_uniq').on(table.id, table.orgId, table.siteId),
  orgIpUnique: uniqueIndex('discovered_assets_org_ip_unique')
    .on(table.orgId, table.ipAddress)
    .where(sql`${table.ipAddress} is not null`),
  lastNetworkIdx: index('discovered_assets_last_network_idx').on(table.lastNetworkId).where(sql`last_network_id IS NOT NULL`),
  // Device move and deletion: the assets that link a device, read under the
  // device lock (services/deviceAssetLockOrder.ts).
  linkedDeviceIdx: index('discovered_assets_linked_device_idx').on(table.linkedDeviceId).where(sql`linked_device_id IS NOT NULL`),
  // Partner API: one site's approved network equipment in id order. The predicate
  // must keep every type routes/partnerApi/{relationships,inventory}.ts ask for.
  partnerExportIdx: index('discovered_assets_partner_export_idx').on(table.orgId, table.siteId, table.id)
    .where(sql`approval_status = 'approved' AND asset_type IN ('printer', 'router', 'switch', 'firewall', 'access_point', 'nas', 'website', 'service')`)
}));

export interface KnownNetworkDevice {
  ip: string;
  mac?: string | null;
  hostname?: string | null;
  assetType?: typeof discoveredAssetTypeEnum.enumValues[number] | null;
  manufacturer?: string | null;
  linkedDeviceId?: string | null;
  firstSeen: string;
  lastSeen: string;
  /**
   * `stored_scan`: the fields were taken from a stored scan result. A record
   * without it was taken from the agent's raw result, whose type (and, for an
   * operator-entered asset, hostname) the stored result does not hold.
   */
  fieldsFrom?: 'stored_scan';
}

export interface DiscoveryProfileAlertSettings {
  enabled: boolean;
  alertOnNew: boolean;
  alertOnDisappeared: boolean;
  alertOnChanged: boolean;
  changeRetentionDays: number;
}

export type { NetworkBaselineScanSchedule, NetworkBaselineAlertSettings } from '@breeze/shared';

export const networkKnownGuests = pgTable('network_known_guests', {
  id: uuid('id').primaryKey().defaultRandom(),
  partnerId: uuid('partner_id').notNull().references(() => partners.id, { onDelete: 'cascade' }),
  macAddress: varchar('mac_address', { length: 17 }).notNull(),
  label: varchar('label', { length: 255 }).notNull(),
  notes: text('notes'),
  addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  partnerMacUnique: uniqueIndex('network_known_guests_partner_mac_unique').on(table.partnerId, table.macAddress),
  partnerIdIdx: index('network_known_guests_partner_id_idx').on(table.partnerId)
}));

export const networkBaselines = pgTable('network_baselines', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  subnet: varchar('subnet', { length: 50 }).notNull(),
  lastScanAt: timestamp('last_scan_at'),
  lastScanJobId: uuid('last_scan_job_id').references(() => discoveryJobs.id, { onDelete: 'set null' }),
  knownDevices: jsonb('known_devices').$type<KnownNetworkDevice[]>().notNull().default([]),
  scanSchedule: jsonb('scan_schedule').$type<NetworkBaselineScanSchedule>(),
  alertSettings: jsonb('alert_settings').$type<NetworkBaselineAlertSettings>().notNull().default({
    newDevice: true,
    disappeared: true,
    changed: true,
    rogueDevice: false
  }),
  // Creator-bound versioned authority envelope. A recurring
  // scan_schedule is an effect that keeps firing long after the request that
  // armed it; without a durable record of WHO armed it the scheduler cannot tell
  // whether that authority still exists. Every arming path (REST create/update,
  // AI tool create/update) writes this envelope from the CURRENT authenticated
  // user in the same transaction as the schedule change and bumps
  // authorityGeneration; the dispatch gate re-resolves it live under a row lock
  // before any discovery job, profile or queue effect. A row with no envelope is
  // fail-closed (never dispatched) — see services/networkBaselineAuthority.ts.
  authorityUserId: uuid('authority_user_id').references(() => users.id, { onDelete: 'set null' }),
  // The arming user's site ceiling at arm time. NULL = unrestricted org access.
  authoritySiteIds: uuid('authority_site_ids').array(),
  authorityPermissionsEpoch: bigint('authority_permissions_epoch', { mode: 'number' }),
  authorityMfaEpoch: integer('authority_mfa_epoch'),
  // sha256 over org_id|site_id|subnet|canonical schedule (enabled + intervalHours
  // only — nextScanAt is rewritten every tick and must not self-invalidate).
  authorityFingerprint: text('authority_fingerprint'),
  authorityGeneration: bigint('authority_generation', { mode: 'number' }).notNull().default(0),
  authorityArmedAt: timestamp('authority_armed_at', { withTimezone: true }),
  scheduleBlockedReason: text('schedule_blocked_reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  authorityUserIdIdx: index('network_baselines_authority_user_id_idx').on(table.authorityUserId),
  orgSiteSubnetUnique: uniqueIndex('network_baselines_org_site_subnet_unique').on(
    table.orgId,
    table.siteId,
    table.subnet
  ),
  orgIdIdx: index('network_baselines_org_id_idx').on(table.orgId),
  siteIdIdx: index('network_baselines_site_id_idx').on(table.siteId)
}));

export const networkEventTypeEnum = pgEnum('network_event_type', [
  'new_device',
  'device_disappeared',
  'device_changed',
  'rogue_device'
]);

export const networkChangeEvents = pgTable('network_change_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  baselineId: uuid('baseline_id').notNull().references(() => networkBaselines.id),
  profileId: uuid('profile_id').references(() => discoveryProfiles.id, { onDelete: 'set null' }),
  eventType: networkEventTypeEnum('event_type').notNull(),
  ipAddress: inet('ip_address').notNull(),
  macAddress: varchar('mac_address', { length: 17 }),
  hostname: varchar('hostname', { length: 255 }),
  assetType: discoveredAssetTypeEnum('asset_type'),
  previousState: jsonb('previous_state'),
  currentState: jsonb('current_state'),
  detectedAt: timestamp('detected_at').defaultNow().notNull(),
  acknowledged: boolean('acknowledged').notNull().default(false),
  acknowledgedBy: uuid('acknowledged_by').references(() => users.id),
  acknowledgedAt: timestamp('acknowledged_at'),
  // ON DELETE SET NULL (2027-01-23-102000, #4342 W3): history that outlives
  // the alert, which closed-alert retention may delete.
  alertId: uuid('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
  linkedDeviceId: uuid('linked_device_id').references(() => devices.id),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (table) => ({
  orgIdIdx: index('network_change_events_org_id_idx').on(table.orgId),
  siteIdIdx: index('network_change_events_site_id_idx').on(table.siteId),
  baselineIdIdx: index('network_change_events_baseline_id_idx').on(table.baselineId),
  profileIdIdx: index('network_change_events_profile_id_idx').on(table.profileId),
  detectedAtIdx: index('network_change_events_detected_at_idx').on(table.detectedAt),
  acknowledgedIdx: index('network_change_events_acknowledged_idx').on(table.acknowledged)
}));

export const networkTopology = pgTable('network_topology', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  sourceType: varchar('source_type', { length: 50 }).notNull(),
  sourceId: uuid('source_id').notNull(),
  targetType: varchar('target_type', { length: 50 }).notNull(),
  targetId: uuid('target_id').notNull(),
  connectionType: varchar('connection_type', { length: 50 }).notNull(),
  interfaceName: text('interface_name'),
  vlan: integer('vlan'),
  bandwidth: integer('bandwidth'),
  latency: real('latency'),
  method: text('method'),
  confidence: text('confidence'),
  createdBy: uuid('created_by'),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).defaultNow(),
  lastVerifiedAt: timestamp('last_verified_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  provenanceUnique: uniqueIndex('ux_network_topology_provenance').on(
    table.orgId, table.siteId, table.sourceType, table.sourceId, table.targetType, table.targetId, table.method
  )
}));

// topology_layout: saved Cytoscape node positions (Phase 3, issue #1728).
// org_id-direct (RLS shape 1): breeze_has_org_access(org_id).
export const topologyLayout = pgTable('topology_layout', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  nodeType: varchar('node_type', { length: 32 }).notNull(), // 'discovered_asset' | 'manual_node'
  nodeId: uuid('node_id').notNull(),
  x: doublePrecision('x').notNull(),
  y: doublePrecision('y').notNull(),
  pinned: boolean('pinned').notNull().default(false),
  updatedBy: uuid('updated_by').references(() => users.id),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  siteNodeUnique: uniqueIndex('topology_layout_site_node_unique')
    .on(table.siteId, table.nodeType, table.nodeId)
}));

// topology_manual_nodes: hand-mapped placeholder gear (Phase 4, issue #1728).
// org_id-direct (RLS shape 1): breeze_has_org_access(org_id). RLS lives in the migration.
export const topologyManualNodes = pgTable('topology_manual_nodes', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  label: text('label').notNull(),
  // 'switch' | 'router' | 'ap' | 'firewall' | 'patch_panel' | 'other' — enforced by a CHECK in the migration
  role: text('role').notNull(),
  notes: text('notes'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  idOrgSiteUnique: uniqueIndex('topology_manual_nodes_id_org_id_site_id_uniq').on(table.id, table.orgId, table.siteId),
  orgSiteIdx: index('topology_manual_nodes_org_site_idx').on(table.orgId, table.siteId)
}));
