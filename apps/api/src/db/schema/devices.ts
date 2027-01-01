import { pgTable, uuid, varchar, text, timestamp, boolean, jsonb, pgEnum, integer, smallint, real, bigint, date, primaryKey, index, unique, uniqueIndex, foreignKey, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { ipClassEnum, organizations, partners, sites } from './orgs';
import { users } from './users';
import { aiInitiatorKindEnum } from './aiInitiator';
import type { ControlPlaneBlockRecord } from '../../services/controlPlaneBlockHealth';
import type { IsolationMechanism, PossibleReplacementReason, BatteryStatus, DesktopAccessState, InterfaceBandwidth, TCCPermissions, VpnPresence } from '@breeze/shared';

export const osTypeEnum = pgEnum('os_type', ['windows', 'macos', 'linux']);
export const deviceStatusEnum = pgEnum('device_status', ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending']);
export const deviceGroupTypeEnum = pgEnum('device_group_type', ['static', 'dynamic']);
export const membershipSourceEnum = pgEnum('membership_source', ['manual', 'dynamic_rule', 'policy']);
export const ipAssignmentTypeEnum = pgEnum('ip_assignment_type', ['dhcp', 'static', 'vpn', 'link-local', 'unknown']);
export const watchdogStatusEnum = pgEnum('watchdog_status', ['connected', 'failover', 'offline']);

export const devices = pgTable('devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  siteId: uuid('site_id').notNull().references(() => sites.id),
  agentId: varchar('agent_id', { length: 64 }).notNull().unique(),
  agentTokenHash: varchar('agent_token_hash', { length: 64 }),
  tokenIssuedAt: timestamp('token_issued_at', { withTimezone: true }),
  previousTokenHash: varchar('previous_token_hash', { length: 64 }),
  previousTokenExpiresAt: timestamp('previous_token_expires_at', { withTimezone: true }),
  watchdogTokenHash: varchar('watchdog_token_hash', { length: 64 }),
  watchdogTokenIssuedAt: timestamp('watchdog_token_issued_at', { withTimezone: true }),
  previousWatchdogTokenHash: varchar('previous_watchdog_token_hash', { length: 64 }),
  previousWatchdogTokenExpiresAt: timestamp('previous_watchdog_token_expires_at', { withTimezone: true }),
  helperTokenHash: varchar('helper_token_hash', { length: 64 }),
  helperTokenIssuedAt: timestamp('helper_token_issued_at', { withTimezone: true }),
  previousHelperTokenHash: varchar('previous_helper_token_hash', { length: 64 }),
  previousHelperTokenExpiresAt: timestamp('previous_helper_token_expires_at', { withTimezone: true }),
  // Issue #2621 — staged credentials for a two-phase rotation. These hashes are
  // accepted for auth while pending, but only become current once the agent
  // confirms it durably persisted the matching plaintext.
  pendingTokenHash: varchar('pending_token_hash', { length: 64 }),
  pendingWatchdogTokenHash: varchar('pending_watchdog_token_hash', { length: 64 }),
  pendingHelperTokenHash: varchar('pending_helper_token_hash', { length: 64 }),
  pendingTokenExpiresAt: timestamp('pending_token_expires_at', { withTimezone: true }),
  mtlsCertSerialNumber: varchar('mtls_cert_serial_number', { length: 128 }),
  mtlsCertExpiresAt: timestamp('mtls_cert_expires_at'),
  mtlsCertIssuedAt: timestamp('mtls_cert_issued_at'),
  mtlsCertCfId: varchar('mtls_cert_cf_id', { length: 128 }),
  // #8318 spec §10.4: the serial of a certificate the server wants replaced;
  // the full heartbeat signals renewCert while it equals mtlsCertSerialNumber.
  // Set by parked-device assignment, never cleared (renewal ends the match).
  mtlsRenewalRequestedSerial: varchar('mtls_renewal_requested_serial', { length: 128 }),
  quarantinedAt: timestamp('quarantined_at'),
  quarantinedReason: varchar('quarantined_reason', { length: 255 }),
  // Task 18: Auto-suspend agent tokens after repeated cross-tenant probe
  // attempts. Suspension is sticky (DB-backed) — reconnects with the same
  // token fail at the auth gate until an operator clears these columns.
  agentTokenSuspendedAt: timestamp('agent_token_suspended_at'),
  agentTokenSuspendedReason: varchar('agent_token_suspended_reason', { length: 100 }),
  // Task 19: Track the last source IP seen on an authenticated agent request.
  // A sudden change (legit agent → different IP) is a strong compromise signal.
  // We audit-log the transition (once per IP per device per 24h via Redis
  // dedup) and update this column fire-and-forget so the next request can
  // compare.
  lastSeenIp: varchar('last_seen_ip', { length: 45 }),
  // Public IP the agent enrolled from (point-in-time; lastSeenIp above tracks
  // the ongoing value). Feeds the abuse-signals sweep's IP-spread heuristics.
  enrollmentIp: varchar('enrollment_ip', { length: 45 }),
  enrollmentIpClass: ipClassEnum('enrollment_ip_class').notNull().default('unknown'),
  enrollmentIpAsn: integer('enrollment_ip_asn'),
  enrollmentIpClassifiedAt: timestamp('enrollment_ip_classified_at', { withTimezone: true }),
  hostname: varchar('hostname', { length: 255 }).notNull(),
  displayName: varchar('display_name', { length: 255 }),
  osType: osTypeEnum('os_type').notNull(),
  deviceRole: varchar('device_role', { length: 30 }).notNull().default('unknown'),
  deviceRoleSource: varchar('device_role_source', { length: 20 }).notNull().default('auto'),
  // Fleet Designer W02 (#5652) — projection of the ACTIVE
  // device_function_assessments row ("what is this device for"), written ONLY
  // by services/deviceFunction.ts in the same transaction as the assessment.
  // Both NULL, or both set, pinned by devices_device_function_source_chk.
  deviceFunction: text('device_function'),
  deviceFunctionSource: text('device_function_source').$type<'ai' | 'manual'>(),
  // Orthogonal virtualization attribute (issue #1387): is this box running on a
  // hypervisor, and which one. Set by the agent from SMBIOS hardware identity
  // strings. Distinct from device_role — a virtual workstation is still a
  // workstation and keeps matching role-based policies; virtualization is a
  // second policy-targeting axis. virtualization_platform is one of
  // VIRTUALIZATION_PLATFORMS (vmware/hyperv/virtualbox/qemu/kvm/xen/bochs/
  // parallels), or null when physical or undetermined.
  isVirtual: boolean('is_virtual').notNull().default(false),
  virtualizationPlatform: varchar('virtualization_platform', { length: 30 }),
  // Workload HOST axis (#3834): does this device host workloads (containers /
  // VMs), of which runtime. Distinct from isVirtual above (the GUEST axis).
  // Written by services/workloads/ingest.ts from runtime DETECTION, never
  // derived from device_workloads rows — an empty Docker host is still a
  // container host. workloadRuntimes is the sorted runtimes whose detection is
  // 'present'; a runtime reported 'unknown' keeps its previous membership.
  hostsWorkloads: boolean('hosts_workloads').notNull().default(false),
  workloadRuntimes: varchar('workload_runtimes', { length: 30 }).array().notNull().default([]),
  osVersion: varchar('os_version', { length: 100 }).notNull(),
  // Hardware Lifecycle report: when the device was bought. Source is 'manual'
  // (operator-entered, never overwritten by sync) or 'vendor' (derived from the
  // warranty provider's ship date). Both NULL or both set —
  // devices_purchase_date_source_chk.
  purchaseDate: date('purchase_date'),
  purchaseDateSource: varchar('purchase_date_source', { length: 20 }).$type<'manual' | 'vendor'>(),
  osBuild: varchar('os_build', { length: 100 }),
  architecture: varchar('architecture', { length: 20 }).notNull(),
  agentVersion: varchar('agent_version', { length: 50 }).notNull(),
  // Resolved helper spawn mode reported by the agent ("always-on" |
  // "on-demand"); on-demand marks RD Session Hosts, where the web UI offers
  // per-session targeting. Null for old agents / non-Windows.
  helperLifecycleMode: varchar('helper_lifecycle_mode', { length: 20 }),
  status: deviceStatusEnum('status').notNull().default('offline'),
  // Quick Support ephemeral device: enrolled for one ad-hoc support session in
  // the hidden per-partner org, purged by the reaper 6h after the session ends.
  // Excluded from license counts, device listings, billing rollups and alert
  // evaluation — but NOT from the status-upkeep path, which the reaper's
  // end-user-stop detection depends on.
  isEphemeral: boolean('is_ephemeral').notNull().default(false),
  // RMM-QA-176: manual maintenance lease. `maintenance_until > now()` — not
  // `status` — is the truth of "a technician put this device into maintenance":
  // the heartbeat overwrites status to 'online' on every beat, so a status read
  // cannot distinguish entry from extension. started_at / started_by are
  // IMMUTABLE across extensions (the original actor stays on the row; each
  // extension's actor is on its audit event). See services/deviceMaintenanceLease.ts.
  maintenanceStartedAt: timestamp('maintenance_started_at', { withTimezone: true }),
  maintenanceUntil: timestamp('maintenance_until', { withTimezone: true }),
  maintenanceReason: varchar('maintenance_reason', { length: 500 }),
  maintenanceStartedBy: uuid('maintenance_started_by').references(() => users.id, { onDelete: 'set null' }),
  lastSeenAt: timestamp('last_seen_at'),
  // #7067 — latest agent-logs ingest time for this device. Written by the
  // logs ingest route (agents/logs.ts), throttled to a conditional UPDATE so
  // a batch that moved the value < 5 min doesn't cost a write on the hot
  // ingest path. NULL = never shipped a log (or predates this column).
  // Not a health signal on its own: agents ship warn+ by default, so a
  // healthy agent can be log-quiet for hours. Shipping health comes from the
  // agent's heartbeat instead (#7067).
  lastLogAt: timestamp('last_log_at', { withTimezone: true }),
  // When the device last reported a full patch scan that covered the updates of
  // its operating system, also one that found nothing. Set only by PUT /agents/:id/patches/pending
  // (routes/agents/patches.ts), and cleared when a new install takes over the
  // row (deviceInstallBoundary). NULL = no such report yet, for example an
  // agent that does not send one; see services/patchScanEvidence.ts.
  lastPatchScanAt: timestamp('last_patch_scan_at', { withTimezone: true }),
  /**
   * When the Windows CVE pass first judged this device (#2291). What it finds on
   * that first pass is the backlog and publishes no events; a fully patched device
   * has no findings that could tell the two apart. Server-owned.
   */
  windowsCvesCheckedAt: timestamp('windows_cves_checked_at', { withTimezone: true }),
  enrolledAt: timestamp('enrolled_at').defaultNow().notNull(),
  // #8318 wave T2: when the CURRENT install enrolled. enrolled_at is the row's
  // first enrollment and never moves; a re-enroll onto this row (the agent
  // presented the row's own token) sets this. NULL on rows from before the
  // column (read as enrolled_at). TPM reattach evidence counts only a key
  // proof made after it (services/deviceReattach/evidence.ts).
  installEnrolledAt: timestamp('install_enrolled_at', { withTimezone: true }).defaultNow(),
  // Bare-metal recovery W04a: stamped by the heartbeat check-in that completes
  // a recovery. recoveredFromSnapshotId is a soft reference to
  // backup_snapshots.id (no FK, like possibleReplacementOfDeviceId above) —
  // a real FK would create a devices <-> backup_snapshots cascade cycle
  // (backup_snapshots.device_id already points the other way), which
  // topologicalCascadeOrder() in tenantCascade.ts rejects outright.
  recoveredAt: timestamp('recovered_at', { withTimezone: true }),
  recoveredFromSnapshotId: uuid('recovered_from_snapshot_id'),
  enrolledBy: uuid('enrolled_by').references(() => users.id),
  // Linked device profiles for multi-boot systems (#2138). NULL => unlinked.
  // When set, the device is one boot profile of a physical machine grouped in
  // `device_link_groups`. A composite FK (link_group_id, org_id) ->
  // device_link_groups(id, org_id) — declared in the migration, not here,
  // matching the users(org_id, partner_id) composite-FK convention — pins every
  // member of a group to the group's org (same-org invariant).
  linkGroupId: uuid('link_group_id'),
  // Member role within an ASYMMETRIC link group (#2308). NULL for unlinked
  // devices and for members of symmetric kinds (multiboot — all peers). For a
  // kind='vm_host' group exactly one member is 'host' (the hypervisor/server
  // record) and the rest are 'guest' (its VMs). Values are app-enforced
  // ('host' | 'guest'), matching kind's varchar-without-CHECK convention.
  // Invariant: link_group_id IS NULL => link_group_role IS NULL (every unlink
  // path clears both together).
  linkGroupRole: varchar('link_group_role', { length: 16 }),
  tags: text('tags').array().default([]),
  customFields: jsonb('custom_fields').default({}),
  managementPosture: jsonb('management_posture'),
  tccPermissions: jsonb('tcc_permissions').$type<TCCPermissions | null>(),
  desktopAccess: jsonb('desktop_access').$type<DesktopAccessState | null>(),
  lastUser: varchar('last_user', { length: 255 }),
  uptimeSeconds: integer('uptime_seconds'),
  isHeadless: boolean('is_headless').notNull().default(false),
  // OS-level pending-reboot flag from the agent heartbeat (Windows registry
  // checks; Linux reboot-required markers / needs-restarting). Self-clears
  // on the first post-reboot heartbeat. Backs the system.rebootRequired
  // filter and the "Reboot pending" UI badge.
  pendingReboot: boolean('pending_reboot').notNull().default(false),
  // Scheduled-restart status denormalized from the agent heartbeat (#3207 W5).
  //
  // Distinct from pendingReboot above: that is the OS saying "a restart is
  // required at some point", these are the agent's RebootManager saying "a
  // restart is booked for this instant, and the end user has postponed it N
  // times". Scalars, not one jsonb column, because `devices` is an org-cascade
  // table and CLAUDE.md forces any open container into the export policy's
  // `excludedOpen` bucket — which would keep reboot status out of tenant
  // exports entirely.
  //
  // All nullable, and NULL is load-bearing: it means "this agent has never
  // reported reboot status" (a pre-#3207 build), which the console must be
  // able to tell apart from "a restart is scheduled that cannot be postponed"
  // (rebootMaxDeferrals === 0). Written from the heartbeat's `rebootStatus`,
  // where an ABSENT field means "no news" (old agents must not wipe the
  // console's view) and an explicit null means "cancelled, or already fired".
  rebootScheduledAt: timestamp('reboot_scheduled_at', { withTimezone: true }),
  rebootDeadline: timestamp('reboot_deadline', { withTimezone: true }),
  rebootSource: varchar('reboot_source', { length: 32 }),
  rebootDeferralsUsed: integer('reboot_deferrals_used'),
  // The deferral budget in force for THIS schedule, read from the agent rather
  // than re-derived from the patch policy: the policy can be edited after a
  // restart is already booked, and the console must show the budget the end
  // user actually has, not the one a tech just saved.
  rebootMaxDeferrals: integer('reboot_max_deferrals'),
  // Current-state power/battery snapshot from the agent heartbeat (#2142).
  // Latest value only — dynamic per-heartbeat state, stored next to uptime /
  // pendingReboot rather than in the device_metrics time-series. null when the
  // agent has never reported (old agent); { present: false } for a real
  // no-battery desktop. Backs the optional "Power" list column and the
  // device-detail Power section.
  batteryStatus: jsonb('battery_status').$type<BatteryStatus | null>(),
  // Active-VPN-client presence snapshot from the agent's periodic network
  // inventory (#2139). Latest value only — fully replaced each network report,
  // stored next to batteryStatus rather than in a time-series/child table.
  // null when the agent has never reported (old agent); [] when reported with
  // no active VPN. Backs the optional "VPN" list column and the device-detail
  // VPN section. Read-only telemetry — no secrets/peers/keys.
  activeVpns: jsonb('active_vpns').$type<VpnPresence[] | null>(),
  watchdogStatus: watchdogStatusEnum('watchdog_status'),
  watchdogLastSeen: timestamp('watchdog_last_seen'),
  watchdogVersion: varchar('watchdog_version', { length: 50 }),
  // The watchdog's OWN reported build edition (#4297), written together with
  // watchdogVersion on every watchdog beat. NULL when the build at
  // watchdogVersion has not reported one (never beaten, a pre-reporting build,
  // or the main agent has since reported a different installed watchdog
  // version). Read via effectiveWatchdogEdition (services/agentEditionCompat),
  // which falls back to agentEdition when this is NULL.
  watchdogEdition: varchar('watchdog_edition', { length: 20 }),
  // Installed breeze-backup version, reported by the agent's heartbeat.
  // Nullable: old agents and devices without the backup binary installed
  // never report one.
  backupVersion: varchar('backup_version', { length: 50 }),
  // Installed Breeze Assist (user helper) version from the heartbeat (#6751).
  // Nullable: old agents and devices without the helper never report one.
  helperVersion: varchar('helper_version', { length: 50 }),
  // #2288 — the control-plane URL the agent last heartbeated to. Reported by
  // the agent; shows fleet position during a server URL migration.
  agentServerUrl: varchar('agent_server_url', { length: 512 }),
  // Asymmetry detector (#800): set when the watchdog is still reporting
  // in but the main agent has gone silent past the offline threshold.
  // Cleared when the main agent next heartbeats. Distinct from
  // status='offline' which only reflects main-agent silence — operators
  // need to know "box alive, only the BreezeAgent service is wedged" so
  // their support workflow is "remote restart" not "physical visit."
  mainAgentSilentSince: timestamp('main_agent_silent_since'),
  // Wave 6 Task 4 (security remediation) — outbound-network-policy capability
  // handshake. 0 (default) = unknown/not enforcing: every pre-existing row
  // and every heartbeat from an agent build that omits `securityCapabilities`
  // entirely. Only the recognized integer version 1 (agent/internal/netpolicy
  // enforcement, Tasks 1-3) is ever written as anything other than 0. Written
  // unconditionally every heartbeat (not sticky), so a downgrade to an older
  // build correctly reports back down to 0. Task 5 gates managed-software
  // dispatch on this value.
  outboundNetworkPolicyVersion: integer('outbound_network_policy_version').notNull().default(0),
  // Non-sticky capability truth: written every heartbeat; omission after a downgrade clears it.
  networkIsolationVersion: integer('network_isolation_version').notNull().default(0),
  networkIsolationMechanism: text('network_isolation_mechanism').$type<IsolationMechanism>(),
  networkIsolationUnsupportedReason: text('network_isolation_unsupported_reason'),
  networkIsolationReady: boolean('network_isolation_ready').notNull().default(false),
  // securityCapabilities.networkIsolationDeadMan (#10103): its own flag, not a level. Same non-sticky contract.
  networkIsolationDeadMan: boolean('network_isolation_dead_man').notNull().default(false),
  // #3409 PR4 — agent capability for encrypted secret-env delivery. 0 for every
  // agent build predating PR4b and for any heartbeat omitting the field; only
  // the recognized integer version 1 is written as anything else. Non-sticky
  // (written every beat), so a downgrade reports back down and the PR4c
  // dispatch gate stops trusting a stale claim. An agent that ignores
  // `secretEnv` would run the script with the credential UNSET, which is why
  // this gates on a declared capability rather than on agentVersion.
  scriptSecretEnvVersion: integer('script_secret_env_version').notNull().default(0),
  // Explicit device-control protocol capabilities. These are rewritten from
  // the current heartbeat rather than accumulated, so old agents and agent
  // downgrades clear stale claims back to zero.
  peripheralPolicyProtocolVersion: integer('peripheral_policy_protocol_version').notNull().default(0),
  rollbackProtocolVersion: integer('rollback_protocol_version').notNull().default(0),
  pamLifetimeProtocolVersion: integer('pam_lifetime_protocol_version').notNull().default(0),
  // Independent of PAM availability: unavailable agents can still retry verification.
  pamReconciliationResetProtocolVersion: integer('pam_reconciliation_reset_protocol_version').notNull().default(0),
  // #8928: 1 = the agent shows PAM outcome notices and may claim pam_request_notify.
  pamUserNotifyProtocolVersion: integer('pam_user_notify_protocol_version').notNull().default(0),
  // PAM ownership epochs (#8203): current ownership epoch. Trigger-managed —
  // advanced by exactly +1 on every org_id change; a caller-written change is
  // refused with 42501. Never set it from app code.
  ownershipEpoch: integer('ownership_epoch').notNull().default(1),
  // PAM ownership epochs W4 (#8206): the ownership epoch whose identity the
  // agent has loaded, as last reported on a heartbeat (signed identity
  // assertion v2). Written only by the heartbeat route, monotonically and never
  // above ownershipEpoch. PAM dispatch requires it to equal ownershipEpoch;
  // NULL counts as acknowledged only at ownershipEpoch = 1.
  agentIdentityEpochAck: integer('agent_identity_epoch_ack'),
  // Reinstall reattach W1a (#8318, spec 2026-10-12-reinstall-reattach-design
  // §4.1): which agent install owns this row. 1 = the original install (every
  // device that was never reattached); advanced by exactly one when a reattach
  // confirm hands the row to a new install, never otherwise
  // (devices_install_incarnation_guard). device_commands rows are stamped with
  // it at insert, and claim/result acceptance refuse an earlier incarnation's
  // rows. incarnation_started_at is NULL exactly while the incarnation is 1
  // (devices_install_incarnation_chk); last_reattached_at backs the
  // "Reinstalled on" badge. Written only by services/deviceInstallBoundary.
  installIncarnation: integer('install_incarnation').notNull().default(1),
  incarnationStartedAt: timestamp('incarnation_started_at', { withTimezone: true }),
  lastReattachedAt: timestamp('last_reattached_at', { withTimezone: true }),
  // Reinstall reattach W1b (#8318 §4.1, §6.2): the agent's declared rebind
  // capability. 1 = the agent follows the bounded rebind (verifies the signed
  // `rebind` directive, stages agent-generated credentials, confirms with the
  // confirm-only token); only such a device can be the SOURCE of a reattach,
  // and only it is sent the directive. Written by enroll and NON-STICKY on
  // every main and parked heartbeat. Not reset at the install boundary: the
  // new install reports its own at enroll.
  rebindProtocolVersion: integer('rebind_protocol_version').notNull().default(0),
  // Breeze Assist per-person credentials (#13240 W04): 1 = the agent mints a
  // per-person credential for each verified Assist session. Non-sticky,
  // rewritten every beat. Reset to 0 at the install boundary.
  assistPrincipalProtocolVersion: smallint('assist_principal_protocol_version').notNull().default(0),
  // Set once, by the first heartbeat that reports protocol 1 inside an enabled
  // rollout (services/assistRollout.ts). Never cleared: from then on the
  // personal Assist routes require a per-person credential on this device.
  assistIdentityEnforcedAt: timestamp('assist_identity_enforced_at', { withTimezone: true }),
  // Revocation-lease capability. 1 = this agent build renews a per-session
  // revocation lease over the command WebSocket and stops the desktop stream
  // when the lease is revoked or expires past its grace window. 0 (default,
  // and every agent that omits the field) means the API has no way to end a
  // live desktop session it can no longer authorize, so all three
  // desktop-start dispatch sites refuse with 503 agent_upgrade_required.
  // Non-sticky, same contract as the versions above: rewritten every beat so a
  // downgrade clears the claim.
  revocationLeaseProtocolVersion: integer('revocation_lease_protocol_version').notNull().default(0),
  // Desktop start/terminal fence capability. 1 = this agent build
  // keeps the durable per-session generation fence (W04/W05) and refuses stale
  // or post-terminal starts. 0 (default, and every agent that omits the field)
  // means unfenced; behind REMOTE_DESKTOP_FENCE_REQUIRED the three
  // desktop-start dispatch sites refuse with 503 agent_upgrade_required, same
  // shape as the revocation-lease gate above. Non-sticky: rewritten every beat.
  desktopFenceProtocolVersion: integer('desktop_fence_protocol_version').notNull().default(0),
  // Consent/notification prompt capability. 1 = this agent build parses the
  // `prompt` block on a desktop-stream-start command and gates on it
  // (consent dialog / on-screen notice) before capturing. 0 (default, and
  // every agent that omits the field) means the agent silently ignores an
  // unfamiliar `prompt` key and streams unconditionally — so any dispatch
  // site that resolves a policy requiring consent or notification must
  // refuse to start rather than send a prompt block a capability-0 agent
  // will not honor. Non-sticky, same contract as the versions above.
  consentPromptProtocolVersion: integer('consent_prompt_protocol_version').notNull().default(0),
  // #3834 — agent capability for workload inventory. 0 for every build
  // predating the collector and for any heartbeat omitting the field; only the
  // recognized integer version 1 is written as anything else. Non-sticky
  // (written every beat), so a downgrade reports back down. The device
  // Workloads view uses it to say "agent too old" instead of "no data".
  workloadInventoryProtocolVersion: integer('workload_inventory_protocol_version').notNull().default(0),
  // Brokered storage-read protocol of the INSTALLED backup helper, reported by
  // the main agent as a top-level heartbeat field. 1 = the helper can restore
  // through a short-lived storage session instead of reusable storage
  // credentials; 0 (every agent that omits the field) = no.
  // Non-sticky: rewritten every beat so a helper downgrade clears the claim.
  //
  // NULL = NOT REPORTED YET: a newly enrolled (or re-enrolled) install whose
  // first heartbeat has not arrived. Unknown is not "old helper": backup and
  // restore dispatch waits for the report rather than choosing the path an
  // old helper would get (services/backupHelperProtocols.ts). The heartbeat
  // always writes a number, so NULL never returns once a report is recorded
  // except through re-enrollment, which resets all three to NULL.
  backupReadProtocolVersion: integer('backup_read_protocol_version'),
  // Snapshot integrity protocol of the INSTALLED backup helper (same report,
  // same non-sticky contract, same NULL = not reported yet). 1 = the helper
  // produces snapshot attestations; 2 = it also checks them at every restore.
  // 0 = neither.
  backupIntegrityProtocolVersion: integer('backup_integrity_protocol_version'),
  // Storage write protocol of the INSTALLED backup helper (same report, same
  // non-sticky contract, same NULL = not reported yet). 1 = the helper writes
  // through brokered storage sessions; 0 = it writes with the configured
  // storage destination.
  backupWriteProtocolVersion: integer('backup_write_protocol_version'),
  // Hyper-V checkpoint backup capability of the same installed helper (#13125
  // W05a), its own field so the write protocol stays at 2. 1 = supported, 0 =
  // not supported (absent from the beat = 0). NULL = not reported yet or the
  // last probe got no answer: a null beat never keeps a stored positive value.
  backupHypervCheckpointProtocolVersion: integer('backup_hyperv_checkpoint_protocol_version'),
  backupSeedProtocolVersion: integer('backup_seed_protocol_version'),
  backupManifestProtocolVersion: integer('backup_manifest_protocol_version'),
  rollbackComponentVersions: jsonb('rollback_component_versions').$type<Record<string, string> | null>(),
  // Agent-reported build edition + migration-needed flag (heartbeat telemetry).
  // Non-sensitive; drives the self-hosted migration banner. Written unconditionally
  // every heartbeat (self-healing), so a resolved condition clears next beat.
  agentEdition: varchar('agent_edition', { length: 20 }),
  migrationRequired: boolean('migration_required').notNull().default(false),
  // #4072 auto edition migration: once-per-device dispatch claim. Stamped
  // atomically (WHERE ... IS NULL) before the migration script is dispatched;
  // never cleared on a dispatched-but-failed dance so a broken device is
  // handled by an operator, not an uninstall/reinstall retry loop.
  editionMigrationDispatchedAt: timestamp('edition_migration_dispatched_at', { withTimezone: true }),
  // #6449 — why the server is withholding update offers from this device.
  // NULL = offers flowing. 'edition_unconfirmed' = the artifact-edition gate
  // (agentAcceptsServedEdition, #4072) refused. Written by the heartbeat ONLY
  // on a state change; `since` is when the current episode began.
  updateOfferWithheldReason: varchar('update_offer_withheld_reason', { length: 50 }),
  updateOfferWithheldSince: timestamp('update_offer_withheld_since', { withTimezone: true }),
  // #4073 — the agent self-update currently being attempted. Stamped by the
  // WS `update_status` message the agent sends before EVERY attempt, cleared
  // by the heartbeat once the reported version reaches the target. An open
  // record that is old and still retrying is a stuck update
  // (isAgentUpdateStuck in @breeze/shared) — detectable without logs.
  updateAttemptTargetVersion: varchar('update_attempt_target_version', { length: 50 }),
  updateAttemptStartedAt: timestamp('update_attempt_started_at', { withTimezone: true }),
  updateAttemptLastAt: timestamp('update_attempt_last_at', { withTimezone: true }),
  updateAttemptCount: integer('update_attempt_count'),
  // #6925 — agent-reported Breeze Assist install problem. NULL = none reported
  // (healthy, Assist off, or an agent too old to report). 'awaiting_server_offer'
  // = enabled but not installed and the server sent no helper version;
  // 'install_abandoned' = the agent gave up installing the offered version
  // (#6927). Written by the heartbeat ONLY on a state change; `since` is when
  // the current episode began.
  helperInstallIssue: varchar('helper_install_issue', { length: 50 }),
  helperInstallIssueSince: timestamp('helper_install_issue_since', { withTimezone: true }),
  // #8620 — agent-reported watchdog install health (#8618 / #7583). NULL =
  // not reported. State and error class are closed vocabularies (see
  // services/watchdogInstallHealth); written by the heartbeat ONLY on a
  // transition. `since` is the server-clock time of the last state change.
  watchdogInstallState: varchar('watchdog_install_state', { length: 20 }),
  watchdogInstallErrorClass: varchar('watchdog_install_error_class', { length: 20 }),
  watchdogInstallSince: timestamp('watchdog_install_since', { withTimezone: true }),
  // #8868 — agent-reported control-plane block episode (a network filter,
  // captive portal or untrusted TLS interceptor answered instead of the
  // server). Written by the heartbeat on transition only (services/
  // controlPlaneBlockHealth). kind is a closed enum, non-null only while an
  // episode is active (drives the list badge). The jsonb holds the last
  // episode incl. network-supplied host/issuer text: export `excludedOpen`,
  // never in PUBLIC_DEVICE_FIELDS; the detail response returns a derived view.
  controlPlaneBlockKind: varchar('control_plane_block_kind', { length: 24 }),
  controlPlaneBlock: jsonb('control_plane_block').$type<ControlPlaneBlockRecord>(),
  // #8608 — agent-reported log-shipping health (#8406). Classified per beat by
  // services/logShippingHealth and written ONLY on a state change. NULL state =
  // unknown (old agent / field absent), never healthy and never failing.
  // 'failing' episodes are timed on the server receive clock via
  // logShippingFailureStartedAt; the "sustained" verdict is derived at read time.
  // lastError is a closed vocabulary (never raw error text), shown only while failing.
  logShippingState: varchar('log_shipping_state', { length: 16 }),
  logShippingFailureStartedAt: timestamp('log_shipping_failure_started_at', { withTimezone: true }),
  logShippingLastError: varchar('log_shipping_last_error', { length: 200 }),
  // Enrollment idempotency (#2764): uninstall intent stamped by the agent's
  // graceful-uninstall notify path (Task 5/6); reaper decommissions once past
  // grace with no re-enrollment heartbeat. possibleReplacementOfDeviceId links
  // a newly enrolled device back to a prior device it may be replacing
  // (collision detection, Task 4) for operator review (Task 7).
  uninstallIntentAt: timestamp('uninstall_intent_at', { withTimezone: true }),
  possibleReplacementOfDeviceId: uuid('possible_replacement_of_device_id'),
  // #8318 §4.1/§7.3 — why and when this (source) row was flagged as a probable
  // reinstall of possibleReplacementOfDeviceId: 'hostname' (the #2764 collision
  // path, or a partner-wide hostname match), 'hardware' (SMBIOS UUID or serial
  // + manufacturer, services/reinstallCandidates) or 'tpm' (reserved, wave T2).
  // NULL exactly when the link is NULL (devices_possible_replacement_reason_chk);
  // devices_possible_replacement_reason_sync nulls both when the link is cleared,
  // including by the link's ON DELETE SET NULL.
  possibleReplacementReason: text('possible_replacement_reason').$type<PossibleReplacementReason>(),
  possibleReplacementDetectedAt: timestamp('possible_replacement_detected_at', { withTimezone: true }),
  // #2787 item 4 — WHEN this device was removed (status flipped to
  // 'decommissioned'). NULL for every device that is not removed, and cleared
  // again on Restore. `updated_at` cannot stand in for it: it moves on every
  // unrelated write after removal, so a retention window built on it would
  // silently extend itself. NULL on a decommissioned row means "removal time
  // unknown" and the purge job treats that as NEVER PURGE (fail closed).
  decommissionedAt: timestamp('decommissioned_at', { withTimezone: true }),
  // Topology site location W3 (#7887, spec S§11): "Keep at <site>" — a technician confirmed this
  // assignment, so no wrong-site suggestion is computed. Cleared by the
  // breeze_devices_site_assignment_confirmation_reset trigger on any site/org change; no expiry.
  siteAssignmentConfirmedAt: timestamp('site_assignment_confirmed_at', { withTimezone: true }),
  // Learned networks (#12369, spec §6): the last accepted network-attachment report — its install epoch and
  // sequence, a digest of its normalized content plus WAN address, and when the server last saw it confirmed.
  // Cleared, with the device's learned_network_devices rows, by the BEFORE UPDATE OF org_id trigger
  // breeze_learned_networks_device_moved on a cross-org move (2027-01-29-100000-learned-networks.sql).
  networkAttachmentEpoch: varchar('network_attachment_epoch', { length: 16 }),
  networkAttachmentSequence: bigint('network_attachment_sequence', { mode: 'number' }),
  networkAttachmentDigest: varchar('network_attachment_digest', { length: 64 }),
  networkAttachmentsConfirmedAt: timestamp('network_attachments_confirmed_at', { withTimezone: true }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  partnerExportUpdatedAt: timestamp('partner_export_updated_at', { precision: 3 }).defaultNow().notNull()
}, (table) => ({
  idOrgSiteUnique: uniqueIndex('devices_id_org_id_site_id_uniq').on(table.id, table.orgId, table.siteId),
  idOrgUnique: uniqueIndex('devices_id_org_id_uniq').on(table.id, table.orgId),
  logShippingFailingIdx: index('devices_log_shipping_failing_idx')
    .on(table.logShippingFailureStartedAt)
    .where(sql`log_shipping_failure_started_at IS NOT NULL`),
  // Bearer-token lookups before any device is known (services/deviceCredentialLookup.ts).
  agentTokenHashIdx: index('devices_agent_token_hash_idx')
    .on(table.agentTokenHash)
    .where(sql`agent_token_hash IS NOT NULL`),
  previousTokenHashIdx: index('devices_previous_token_hash_idx')
    .on(table.previousTokenHash)
    .where(sql`previous_token_hash IS NOT NULL`),
  helperTokenHashIdx: index('devices_helper_token_hash_idx')
    .on(table.helperTokenHash)
    .where(sql`helper_token_hash IS NOT NULL`),
  previousHelperTokenHashIdx: index('devices_previous_helper_token_hash_idx')
    .on(table.previousHelperTokenHash)
    .where(sql`previous_helper_token_hash IS NOT NULL`),
  pendingHelperTokenHashIdx: index('devices_pending_helper_token_hash_idx')
    .on(table.pendingHelperTokenHash)
    .where(sql`pending_helper_token_hash IS NOT NULL`),
}));

// Linked device profiles for multi-boot systems (#2138). One row per physical
// machine whose OS boot profiles are surfaced as separate device records. This
// is a NON-destructive UI/monitoring overlay — the linked device rows keep all
// of their own inventory/software/scripts/history/audit. Shape 1 (direct
// org_id): auto-discovered by the rls-coverage contract test. Membership lives
// on `devices.link_group_id` (one group per device), not a child table.
export const deviceLinkGroups = pgTable('device_link_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  // What the link MEANS. 'multiboot' (v1, #2138): members are peer boot
  // profiles of one physical machine. 'vm_host' (#2308): asymmetric — one
  // member is the host server (devices.link_group_role = 'host') and the rest
  // are its guest VMs ('guest'), nested under the host in the device list.
  kind: varchar('kind', { length: 32 }).notNull().default('multiboot'),
  name: varchar('name', { length: 255 }),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  orgIdIdx: index('device_link_groups_org_id_idx').on(table.orgId),
  // UNIQUE INDEX (not a constraint) to match the migration's
  // `CREATE UNIQUE INDEX` and satisfy db:check-drift — same convention as the
  // pax8/ticketMailbox composite-(id, axis) FK targets. Backs the composite FK
  // devices(link_group_id, org_id) -> device_link_groups(id, org_id).
  idOrgUnique: uniqueIndex('device_link_groups_id_org_id_uniq').on(table.id, table.orgId),
}));

export const deviceHardware = pgTable('device_hardware', {
  deviceId: uuid('device_id').primaryKey().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  cpuModel: varchar('cpu_model', { length: 255 }),
  cpuCores: integer('cpu_cores'),
  cpuThreads: integer('cpu_threads'),
  ramTotalMb: integer('ram_total_mb'),
  diskTotalGb: integer('disk_total_gb'),
  gpuModel: varchar('gpu_model', { length: 255 }),
  serialNumber: varchar('serial_number', { length: 100 }),
  // #9593: SMBIOS system SKU (HP's product number). NULL until an agent reports one.
  productSku: varchar('product_sku', { length: 100 }),
  manufacturer: varchar('manufacturer', { length: 255 }),
  model: varchar('model', { length: 255 }),
  motherboardManufacturer: varchar('motherboard_manufacturer', { length: 255 }),
  motherboardProduct: varchar('motherboard_product', { length: 255 }),
  motherboardVersion: varchar('motherboard_version', { length: 255 }),
  biosVersion: varchar('bios_version', { length: 100 }),
  // #8318 §7.2 — SMBIOS system UUID, canonical lower-case form; placeholders and
  // malformed values are stored NULL. A reinstall hint, never authority. Partial
  // indexes device_hardware_system_uuid_idx and device_hardware_serial_vendor_idx
  // (2027-01-23-090200) serve the partner-wide candidate search.
  systemUuid: uuid('system_uuid'),
  // Memory summary (#5351). All NULL until an agent reports a valid `memory`
  // block; `memoryObservedAt` is when one was last applied (updatedAt also
  // advances when memory collection failed). See device_memory_modules.
  memorySlotsTotal: integer('memory_slots_total'),
  memoryMaxCapacityMb: integer('memory_max_capacity_mb'),
  memorySoldered: boolean('memory_soldered'),
  memoryObservedAt: timestamp('memory_observed_at'),
  // #8318 T1 (§12.2): the TPM endorsement-key baseline. tpmEkPubSha256 is the
  // SHA-256 of the EK's SubjectPublicKeyInfo, written ONLY by the attestation
  // route after a proof of possession, and only as the FIRST baseline: a
  // different proven EK lands in tpmEkMismatch* for an operator's review and
  // never replaces it. Never set by the inventory writer, never returned by
  // generic reads (DEVICE_HARDWARE_READ_COLUMNS). tpmAvailable is what the
  // hardware report says. Migration 2027-01-28-190000.
  tpmEkPubSha256: varchar('tpm_ek_pub_sha256', { length: 64 }),
  tpmAttestedAt: timestamp('tpm_attested_at', { withTimezone: true }),
  tpmEkMismatchSha256: varchar('tpm_ek_mismatch_sha256', { length: 64 }),
  tpmEkMismatchAt: timestamp('tpm_ek_mismatch_at', { withTimezone: true }),
  tpmAvailable: boolean('tpm_available'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  partnerExportUpdatedAt: timestamp('partner_export_updated_at', { precision: 3 }).defaultNow().notNull()
}, (table) => [
  check('device_hardware_tpm_ek_pub_sha256_chk', sql`${table.tpmEkPubSha256} IS NULL OR ${table.tpmEkPubSha256} ~ '^[0-9a-f]{64}$'`),
  check('device_hardware_tpm_baseline_shape_chk', sql`(${table.tpmEkPubSha256} IS NULL) = (${table.tpmAttestedAt} IS NULL)`),
  check('device_hardware_tpm_ek_mismatch_sha256_chk', sql`${table.tpmEkMismatchSha256} IS NULL OR ${table.tpmEkMismatchSha256} ~ '^[0-9a-f]{64}$'`),
  check('device_hardware_tpm_ek_mismatch_shape_chk', sql`(${table.tpmEkMismatchSha256} IS NULL) = (${table.tpmEkMismatchAt} IS NULL) AND (${table.tpmEkMismatchSha256} IS NULL OR ${table.tpmEkPubSha256} IS NOT NULL)`),
]);

// Resource-specific material fingerprints for reconstruction exports. Deferred
// database triggers refresh these only when the final durable child state has
// actually changed, so periodic delete/reinsert inventory collection and
// heartbeat fields do not create false incremental changes.
export const partnerExportDeviceMaterialState = pgTable('partner_export_device_material_state', {
  deviceId: uuid('device_id').primaryKey().references(() => devices.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  inventoryUpdatedAt: timestamp('inventory_updated_at', { precision: 3 }).defaultNow().notNull(),
  softwareUpdatedAt: timestamp('software_updated_at', { precision: 3 }).defaultNow().notNull(),
  relationshipsUpdatedAt: timestamp('relationships_updated_at', { precision: 3 }).defaultNow().notNull(),
}, (table) => ({
  orgIdIdx: index('partner_export_device_material_state_org_id_idx').on(table.orgId),
  orgDeviceUnique: uniqueIndex('partner_export_device_material_state_org_device_uniq').on(table.orgId, table.deviceId),
}));

export const partnerExportSiteMaterialState = pgTable('partner_export_site_material_state', {
  siteId: uuid('site_id').primaryKey().references(() => sites.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  inventoryUpdatedAt: timestamp('inventory_updated_at', { precision: 3 }).defaultNow().notNull(),
  relationshipsUpdatedAt: timestamp('relationships_updated_at', { precision: 3 }).defaultNow().notNull(),
}, (table) => ({
  orgIdIdx: index('partner_export_site_material_state_org_id_idx').on(table.orgId),
  orgSiteUnique: uniqueIndex('partner_export_site_material_state_org_site_uniq').on(table.orgId, table.siteId),
}));

export const deviceNetwork = pgTable('device_network', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  interfaceName: text('interface_name').notNull(),
  // 64 (not 17) to fit Windows pseudo-interface (Teredo/ISATAP) and
  // InfiniBand EUI-64 / tunnel MACs — matches the agent payload schema's
  // z.string().max(64) (see routes/agents/schemas.ts). See migration
  // 2026-08-04-widen-device-mac-address-columns.sql (Sentry BREEZE-3).
  macAddress: varchar('mac_address', { length: 64 }),
  ipAddress: varchar('ip_address', { length: 45 }),
  ipType: varchar('ip_type', { length: 4 }).notNull().default('ipv4'),
  isPrimary: boolean('is_primary').notNull().default(false),
  // NOTE: never written. The inventory ingest (routes/agents/inventory.ts)
  // omits it and no other writer exists, so this column is always NULL.
  // The device's public/WAN address lives on devices.last_seen_ip instead.
  publicIp: varchar('public_ip', { length: 45 }),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  // Device-detail readers filter by device_id (device-detail /network,
  // cascade delete, the Devices-list LAN IP lookup). See migration
  // 2026-08-07-device-network-device-id-index.sql.
  deviceIdIdx: index('device_network_device_id_idx').on(table.deviceId),
  orgMacIdx: index('device_network_org_mac_idx').on(table.orgId, sql`lower(${table.macAddress})`),
}));

export const deviceIpHistory = pgTable('device_ip_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  interfaceName: text('interface_name').notNull(),
  ipAddress: varchar('ip_address', { length: 45 }).notNull(),
  ipType: varchar('ip_type', { length: 4 }).notNull().default('ipv4'),
  assignmentType: ipAssignmentTypeEnum('assignment_type').notNull().default('unknown'),
  // 64 to match device_network.mac_address — same agent-reported hardware
  // addresses (Teredo/ISATAP/InfiniBand can exceed 17 chars). See migration
  // 2026-08-04-widen-device-mac-address-columns.sql.
  macAddress: varchar('mac_address', { length: 64 }),
  subnetMask: varchar('subnet_mask', { length: 45 }),
  gateway: varchar('gateway', { length: 45 }),
  dnsServers: text('dns_servers').array(),
  firstSeen: timestamp('first_seen').notNull().defaultNow(),
  lastSeen: timestamp('last_seen').notNull().defaultNow(),
  isActive: boolean('is_active').notNull().default(true),
  deactivatedAt: timestamp('deactivated_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  deviceIdIdx: index('device_ip_history_device_id_idx').on(table.deviceId),
  orgIdIdx: index('device_ip_history_org_id_idx').on(table.orgId),
  orgMacIdx: index('device_ip_history_org_mac_idx').on(table.orgId, sql`lower(${table.macAddress})`),
  ipAddressIdx: index('device_ip_history_ip_address_idx').on(table.ipAddress),
  firstSeenIdx: index('device_ip_history_first_seen_idx').on(table.firstSeen),
  lastSeenIdx: index('device_ip_history_last_seen_idx').on(table.lastSeen),
  isActiveIdx: index('device_ip_history_is_active_idx').on(table.isActive),
  ipAddressTimeIdx: index('device_ip_history_ip_time_idx').on(table.ipAddress, table.firstSeen, table.lastSeen),
}));

export const deviceDisks = pgTable('device_disks', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  mountPoint: varchar('mount_point', { length: 255 }).notNull(),
  device: varchar('device', { length: 255 }),
  fsType: varchar('fs_type', { length: 50 }),
  totalGb: real('total_gb').notNull(),
  usedGb: real('used_gb').notNull(),
  freeGb: real('free_gb').notNull(),
  usedPercent: real('used_percent').notNull(),
  health: varchar('health', { length: 50 }).default('healthy'),
  isOsVolume: boolean('is_os_volume'),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});

// Per-slot memory inventory (#5351). One row per physical slot, populated or
// empty (populated = false). Synced by slotKey from the agent's hardware
// report (services/inventoryChildSync.ts syncDeviceMemoryModules), so row ids
// survive unchanged reports. Migration:
// 2026-11-01-110000-device-memory-modules.sql, which also declares the
// composite FK DEFERRABLE INITIALLY IMMEDIATE (drizzle's foreignKey() builder
// has no deferrable option) and installs the partner-export material triggers.
export const deviceMemoryModules = pgTable('device_memory_modules', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  slotKey: varchar('slot_key', { length: 160 }).notNull(),
  slotIndex: integer('slot_index').notNull(),
  locator: varchar('locator', { length: 128 }).notNull(),
  bankLabel: varchar('bank_label', { length: 128 }),
  populated: boolean('populated').notNull(),
  capacityMb: integer('capacity_mb'),
  memoryType: varchar('memory_type', { length: 32 }),
  formFactor: varchar('form_factor', { length: 32 }),
  speedMts: integer('speed_mts'),
  configuredSpeedMts: integer('configured_speed_mts'),
  manufacturer: varchar('manufacturer', { length: 128 }),
  partNumber: varchar('part_number', { length: 128 }),
  serialNumber: varchar('serial_number', { length: 128 }),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  deviceSlotKeyUnique: uniqueIndex('device_memory_modules_device_slot_key_uniq').on(table.deviceId, table.slotKey),
  orgIdIdx: index('device_memory_modules_org_id_idx').on(table.orgId),
  deviceOrgFk: foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'device_memory_modules_device_org_fk',
  }).onUpdate('cascade').onDelete('cascade'),
}));

export const deviceMetrics = pgTable('device_metrics', {
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  timestamp: timestamp('timestamp').notNull(),
  cpuPercent: real('cpu_percent').notNull(),
  ramPercent: real('ram_percent').notNull(),
  ramUsedMb: integer('ram_used_mb').notNull(),
  diskPercent: real('disk_percent').notNull(),
  diskUsedGb: real('disk_used_gb').notNull(),
  diskActivityAvailable: boolean('disk_activity_available'),
  diskReadBytes: bigint('disk_read_bytes', { mode: 'bigint' }),
  diskWriteBytes: bigint('disk_write_bytes', { mode: 'bigint' }),
  diskReadBps: bigint('disk_read_bps', { mode: 'bigint' }),
  diskWriteBps: bigint('disk_write_bps', { mode: 'bigint' }),
  diskReadOps: bigint('disk_read_ops', { mode: 'bigint' }),
  diskWriteOps: bigint('disk_write_ops', { mode: 'bigint' }),
  networkInBytes: bigint('network_in_bytes', { mode: 'bigint' }),
  networkOutBytes: bigint('network_out_bytes', { mode: 'bigint' }),
  bandwidthInBps: bigint('bandwidth_in_bps', { mode: 'bigint' }),
  bandwidthOutBps: bigint('bandwidth_out_bps', { mode: 'bigint' }),
  interfaceStats: jsonb('interface_stats').$type<InterfaceBandwidth[]>(),
  processCount: integer('process_count'),
  customMetrics: jsonb('custom_metrics')
}, (table) => ({
  pk: primaryKey({ columns: [table.deviceId, table.timestamp] })
}));

export type TopProcess = {
  name: string;
  pid: number;
  cpu: number;
  ramMb: number;
  diskBps?: number;
  netBps?: number;
};

export const deviceProcessSamples = pgTable('device_process_samples', {
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  timestamp: timestamp('timestamp', { withTimezone: true }).notNull(),
  agentTimestamp: timestamp('agent_timestamp', { withTimezone: true }),
  topProcesses: jsonb('top_processes').$type<TopProcess[]>().notNull()
}, (table) => ({
  pk: primaryKey({ columns: [table.deviceId, table.timestamp] })
}));

export const deviceSoftware = pgTable('device_software', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 500 }).notNull(),
  version: varchar('version', { length: 100 }),
  publisher: varchar('publisher', { length: 255 }),
  installDate: date('install_date'),
  installLocation: text('install_location'),
  isSystem: boolean('is_system').notNull().default(false),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});

export const deviceRegistryState = pgTable('device_registry_state', {
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  registryPath: text('registry_path').notNull(),
  valueName: text('value_name').notNull(),
  valueData: text('value_data'),
  valueType: varchar('value_type', { length: 64 }),
  /** valueData holds only the start of a longer reported value. */
  valueTruncated: boolean('value_truncated').notNull().default(false),
  collectedAt: timestamp('collected_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  pk: primaryKey({ columns: [table.deviceId, table.registryPath, table.valueName] })
}));

export const deviceConfigState = pgTable('device_config_state', {
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  filePath: text('file_path').notNull(),
  configKey: text('config_key').notNull(),
  configValue: text('config_value'),
  /** configValue holds only the start of a longer reported value. */
  valueTruncated: boolean('value_truncated').notNull().default(false),
  collectedAt: timestamp('collected_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  pk: primaryKey({ columns: [table.deviceId, table.filePath, table.configKey] })
}));

export const deviceGroups = pgTable('device_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  // org_id XOR partner_id (#10521). NULL org_id = a partner-owned group whose
  // members live in every org of the partner; memberships keep the DEVICE's org.
  // Use services/deviceGroupOwnership.ts helpers, never `group.orgId` alone.
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),
  siteId: uuid('site_id').references(() => sites.id),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  type: deviceGroupTypeEnum('type').notNull().default('static'),
  rules: jsonb('rules'),
  filterConditions: jsonb('filter_conditions'),
  filterFieldsUsed: text('filter_fields_used').array().default([]),
  filterRevision: integer('filter_revision').notNull().default(1),
  evaluatedRevision: integer('evaluated_revision').notNull().default(0),
  evaluatedAt: timestamp('evaluated_at'),
  evaluationFailedOrgs: integer('evaluation_failed_orgs').notNull().default(0),
  // The filter revision whose review state a save settled (#13824 C7): a
  // partner-wide group's evaluation narrows its stored field list in a way
  // that changes whether it is reviewed only for this revision. NULL: none.
  reviewSettledRevision: integer('review_settled_revision'),
  // When an evaluation of this org group last failed; cleared by the next
  // evaluation that stamps the group (#13430).
  evaluationFailedAt: timestamp('evaluation_failed_at'),
  // Set in the transaction of a queued evaluation that changed this org
  // group's members; cleared once the groups whose rules reference it are
  // queued, unless a later evaluation set a newer mark. The 15-minute sweep
  // queues a group whose mark is more than 5 minutes old (#13430).
  fanOutOwedAt: timestamp('fan_out_owed_at'),
  parentId: uuid('parent_id'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  // Composite-FK target for contract_lines(device_group_id, org_id) (#3205 W02).
  // Created in SQL migration 2026-10-06-100100; declared here for db:check-drift.
  idOrgUnique: uniqueIndex('device_groups_id_org_id_uniq').on(table.id, table.orgId),
  partnerIdIdx: index('device_groups_partner_id_idx').on(table.partnerId).where(sql`partner_id IS NOT NULL`),
}));

export const deviceGroupMemberships = pgTable('device_group_memberships', {
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  groupId: uuid('group_id').notNull().references(() => deviceGroups.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  isPinned: boolean('is_pinned').notNull().default(false),
  addedAt: timestamp('added_at').defaultNow().notNull(),
  addedBy: membershipSourceEnum('added_by').notNull().default('manual')
}, (table) => ({
  pk: primaryKey({ columns: [table.deviceId, table.groupId] }),
  // #3182 / #10521 W1: membership.org_id remains the device's organization.
  // The device composite FK is DEFERRABLE INITIALLY DEFERRED in
  // 2026-10-09-000200 (Drizzle has no deferrable option). The deferred owner
  // trigger in 2027-01-12-200100-device-group-membership-owner-integrity.sql
  // replaces the group composite FK: an org group must match membership.org_id;
  // a partner group must match that organization's partner. Both checks wait
  // until COMMIT so the device-move detach and merge repoints can finish.
  deviceOrgFk: foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'device_group_memberships_device_org_fk',
  }),
}));

// A person's decision about one device in one device group (#13824), kept
// beside the rule's memberships. org_id is the DEVICE's organization, as on
// memberships. The device composite FK is DEFERRABLE INITIALLY DEFERRED in
// 2027-02-17-110000-device-group-admissions.sql (Drizzle has no deferrable
// option): breeze_cascade_device_org_id() deletes these rows on a device org
// move before COMMIT checks it. The deferred owner trigger in that migration
// holds an org group's admission to that org and a partner group's to an org
// of that partner.
export const deviceGroupAdmissionStateEnum = pgEnum('device_group_admission_state', ['admitted', 'dismissed']);

export const deviceGroupAdmissions = pgTable('device_group_admissions', {
  groupId: uuid('group_id').notNull().references(() => deviceGroups.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull(),
  orgId: uuid('org_id').notNull(),
  state: deviceGroupAdmissionStateEnum('state').notNull(),
  decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: timestamp('decided_at', { withTimezone: true }).defaultNow().notNull(),
  /** device_groups.filter_revision the person saw when deciding. */
  groupRevision: integer('group_revision').notNull(),
  /** A person chose to keep the admission while the rule does not match. */
  keptAt: timestamp('kept_at', { withTimezone: true }),
}, (table) => ({
  pk: primaryKey({ name: 'device_group_admissions_pkey', columns: [table.groupId, table.deviceId] }),
  deviceOrgFk: foreignKey({
    columns: [table.deviceId, table.orgId],
    foreignColumns: [devices.id, devices.orgId],
    name: 'device_group_admissions_device_org_fk',
  }),
  deviceIdx: index('device_group_admissions_device_idx').on(table.deviceId),
  orgIdx: index('device_group_admissions_org_idx').on(table.orgId),
}));

// Audit log for group membership changes
export const groupMembershipLogActionEnum = pgEnum('group_membership_log_action', ['added', 'removed']);
export const groupMembershipLogReasonEnum = pgEnum('group_membership_log_reason', [
  'manual',
  'filter_match',
  'filter_unmatch',
  'pinned',
  'unpinned'
]);

export const groupMembershipLog = pgTable('group_membership_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull().references(() => deviceGroups.id),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  action: groupMembershipLogActionEnum('action').notNull(),
  reason: groupMembershipLogReasonEnum('reason').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (table) => ({
  // The fleet-step group gate's (group_id, device_id) lookup (#12666). Built
  // CONCURRENTLY in 2027-01-30-170000; declared here for db:check-drift.
  groupDeviceIdx: index('group_membership_log_group_device_idx').on(table.groupId, table.deviceId),
}));

export const deviceCommands = pgTable('device_commands', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  type: varchar('type', { length: 50 }).notNull(),
  payload: jsonb('payload'),
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  targetRole: varchar('target_role', { length: 20 }).notNull().default('agent'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  executedAt: timestamp('executed_at'),
  completedAt: timestamp('completed_at'),
  result: jsonb('result'),
  // Provenance for self_uninstall commands: WHY this uninstall was queued.
  // NULL on existing rows and on commands queued by callers that don't set
  // it -- NULL means "no exemption, no widened auth", fail-closed by
  // construction. See 2026-09-10-device-command-uninstall-provenance.sql.
  uninstallReasons: text('uninstall_reasons').array(),
  deviceRemoveExpiresAt: timestamp('device_remove_expires_at', { withTimezone: true }),
  // #5128 -- deadline by which an agent must CLAIM this row (the DELIVERY
  // clock). NULL = legacy rule (execution timeout measured from created_at).
  // See services/commandOfflinePolicy.ts and jobs/staleCommandReaper.ts.
  deliverBy: timestamp('deliver_by', { withTimezone: true }),
  // #3578 -- the last in-flight stage the agent reported for this command over
  // the `command_progress` WS frame (services/commandProgress.ts), and when it
  // reported it. NULL on every row from an agent that predates the frame, and
  // until the first report. Advisory only: nothing gates on it -- terminal
  // state is still owned by `status`. See
  // 2026-11-08-113300-device-commands-progress-stage.sql.
  progressStage: varchar('progress_stage', { length: 32 }),
  progressAt: timestamp('progress_at', { withTimezone: true }),
  // #5128 -- the device's org at enqueue. PROVENANCE, not tenancy: compared at
  // claim time to cancel rows whose device has since moved org. Deliberately
  // NOT named org_id so the RLS/cascade auto-discovery keeps device_commands
  // system-scoped (agent WS path, no RLS -- see CLAUDE.md).
  submittedOrgId: uuid('submitted_org_id').references(() => organizations.id, { onDelete: 'set null' }),
  // --- AI origin attribution (#5022 W01) ---------------------------------
  // Bare uuids, no FK: a system-scoped command row must never be blockable or
  // mutable by the lifecycle of an ai_sessions / ai_agent_runs row. Neither
  // name is `org_id`, so the RLS and cascade auto-discovery still treat this
  // table as system-scoped (both key on the literal column name).
  aiInitiatorKind: aiInitiatorKindEnum('ai_initiator_kind'),
  aiSessionId: uuid('ai_session_id'),
  aiAgentRunId: uuid('ai_agent_run_id'),
  // Reinstall reattach W1a (#8318 §4.2): the devices.install_incarnation this
  // row was enqueued for. Stamped by the device_commands_stamp_incarnation
  // trigger on EVERY insert (a value written here is overwritten) and
  // immutable after. NULL only on rows from before the trigger, and a NULL
  // counts as incarnation 1. See services/commandIncarnation.ts.
  deviceIncarnation: integer('device_incarnation'),
  // #13202 -- server-only marker: the server's restart decision
  // (services/restartBitLocker.ts) put the BitLocker-suspend key on this row's
  // payload. Set only through queueCommand's `bitlockerSuspend` option and the
  // mobile quick action; a row carrying the key without it is cancelled at
  // claim (services/restartSuspendFence.ts). See
  // 2027-02-19-180000-device-commands-bitlocker-suspend.sql.
  bitlockerSuspend: boolean('bitlocker_suspend').notNull().default(false),
  // #14621 -- when the server delivered this row a second time, after the agent
  // proved it never accepted the first delivery. NULL = delivered at most once.
  // The reconcile re-send's compare-and-set sets it (services/commandReconcile.ts),
  // so a row is re-sent once at most. See
  // 2027-02-26-100000-device-commands-redelivered-at.sql.
  redeliveredAt: timestamp('redelivered_at', { withTimezone: true }),
  // #5137 -- who queued this row in their own session and the permission it
  // needs, re-checked when the device claims it. One user id, a permission name
  // and the session scope, nothing else; NULL = none recorded.
  // Written by queueCommand, read by partitionClaimable. See
  // services/commandAuthorizationSubject.ts and
  // 2027-02-28-150000-device-commands-authorization-subject.sql.
  authorizationSubject: jsonb('authorization_subject'),
  // #16022 -- the order of writing, for commands with the same `created_at` (all
  // of one transaction). The database numbers every row; never set it. NULL on
  // rows from before the column. Read by services/commandOlderInFlight.ts. Not
  // for a client: it counts the commands of every tenant (stripped in
  // services/commandAudit.ts). See 2027-03-05-150000-device-commands-queue-seq.sql.
  queueSeq: bigint('queue_seq', { mode: 'number' }).default(sql`nextval('device_commands_queue_seq_seq'::regclass)`)
}, (table) => ({
  // #4342 W1 retention (2027-01-23-101000, built CONCURRENTLY). The job's
  // terminal-age scan, and its keep-newest-per-reader probe
  // (jobs/deviceCommandRetention.ts KEEP_NEWEST_COMMAND_READERS). Older
  // device_commands indexes live only in their migrations.
  terminalAgeIdx: index('idx_device_commands_terminal_age')
    .on(sql`(COALESCE(${table.completedAt}, ${table.createdAt}))`)
    .where(sql`${table.status} IN ('completed', 'failed', 'timeout', 'cancelled')`),
  keepNewestIdx: index('idx_device_commands_keep_newest')
    .on(table.deviceId, table.type, sql`${table.createdAt} DESC`)
    .where(sql`${table.type} IN ('patch_scan', 'set_log_level', 'self_uninstall', 'oem_update_run', 'oem_update_release')`),
  // #14948: the look for a newer command of the type before a reconcile re-send
  // (services/commandReconcile.ts notSuperseded). set_log_level is served by
  // keepNewestIdx. See 2027-02-28-170000 (built CONCURRENTLY).
  latestWinsIdx: index('idx_device_commands_latest_wins')
    .on(table.deviceId, table.type, sql`${table.createdAt} DESC`)
    .where(sql`${table.type} IN ('set_auto_update', 'apply_browser_policy', 'peripheral_policy_sync', 'peripheral_policy_sync_v2')`),
  // All of a device's commands, whatever their type or status: the command list
  // and patch history pages. See 2027-03-05-103000 (built CONCURRENTLY).
  deviceIdx: index('idx_device_commands_device').on(table.deviceId),
  // #15467: the disk scans of a device, by scanned volume
  // (services/filesystemAutomaticScan.ts loadAutomaticScanFacts). See
  // 2027-03-05-110000 (built CONCURRENTLY).
  filesystemScanIdx: index('idx_device_commands_filesystem_scan')
    .on(table.deviceId, sql`(left(coalesce(${table.payload} ->> 'path', ''), 200))`, sql`${table.createdAt} DESC`)
    .where(sql`${table.type} = 'filesystem_analysis'`),
}));

export const connectionProtocolEnum = pgEnum('connection_protocol', ['tcp', 'tcp6', 'udp', 'udp6']);

export const deviceConnections = pgTable('device_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  protocol: connectionProtocolEnum('protocol').notNull(),
  localAddr: text('local_addr').notNull(),
  localPort: integer('local_port').notNull(),
  remoteAddr: text('remote_addr'),
  remotePort: integer('remote_port'),
  state: varchar('state', { length: 20 }),
  pid: integer('pid'),
  processName: varchar('process_name', { length: 255 }),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (table) => ({
  devicePortStateIdx: index('device_connections_device_port_state_idx').on(
    table.deviceId,
    table.localPort,
    table.state
  ),
  deviceUpdatedIdx: index('device_connections_device_updated_idx').on(table.deviceId, table.updatedAt)
}));

// Boot performance metrics - stores boot time history and startup item analysis per device
export interface BootStartupItem {
  itemId?: string;
  name: string;
  type: 'service' | 'run_key' | 'startup_folder' | 'login_item' | 'launch_agent' | 'launch_daemon' | 'systemd' | 'cron' | 'init_d';
  path: string;
  enabled: boolean;
  cpuTimeMs: number;
  diskIoBytes: number;
  impactScore: number;
}

export const deviceBootMetrics = pgTable('device_boot_metrics', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  bootTimestamp: timestamp('boot_timestamp').notNull(),
  biosSeconds: real('bios_seconds'),
  osLoaderSeconds: real('os_loader_seconds'),
  desktopReadySeconds: real('desktop_ready_seconds'),
  totalBootSeconds: real('total_boot_seconds').notNull(),
  startupItemCount: integer('startup_item_count').notNull(),
  startupItems: jsonb('startup_items').notNull().$type<BootStartupItem[]>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  deviceBootIdx: index('device_boot_metrics_device_boot_idx').on(table.deviceId, table.bootTimestamp),
  deviceCreatedIdx: index('device_boot_metrics_device_created_idx').on(table.deviceId, table.createdAt),
  orgDeviceIdx: index('device_boot_metrics_org_device_idx').on(table.orgId, table.deviceId),
  // export_dataset boot_performance pages (org_id, boot_timestamp, id) DESC.
  orgBootIdx: index('device_boot_metrics_org_boot_idx').on(table.orgId, table.bootTimestamp.desc(), table.id.desc()),
  deviceBootUnique: unique('device_boot_metrics_device_boot_uniq').on(table.deviceId, table.bootTimestamp),
}));
