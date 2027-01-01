import { z } from 'zod';
import { isIP } from 'node:net';
import { softwareInventoryReportSchema, networkIsolationReportSchema, ISOLATION_MECHANISMS, truncated, type RestorePointOutcome } from '@breeze/shared';
import { promptHostTelemetrySchema } from '@breeze/shared/promptHost';
import { redactSecretsFromOutput } from '../../services/secretRedaction';
import { MAX_AGENT_WARRANTY_ENTITLEMENTS } from '../../services/warrantyDataSources';
import { PG_UUID_REGEX } from '../../utils/uuid';
import { normalizeSystemUuid } from '../../services/reinstallCandidates/systemUuid';
import { BACKUP_SNAPSHOT_ID_MAX_LENGTH } from '../../db/schema/backupConstants';
import { DEVICE_POLICY_STATE_ROW_LIMIT } from './policyStateLimits';
import {
  ONEDRIVE_DRIFT_ENTRIES_MAX,
  ONEDRIVE_DRIFT_ENTRY_KEYS_MAX,
  ONEDRIVE_DRIFT_KEY_MAX,
  ONEDRIVE_DRIFT_VALUE_MAX,
  ONEDRIVE_ENTITLED_LIBRARIES_MAX,
  ONEDRIVE_KFM_FOLDER_NAME_MAX,
  ONEDRIVE_KFM_FOLDERS_MAX,
  ONEDRIVE_KFM_STATE_MAX,
  ONEDRIVE_LIBRARY_STRING_MAX,
  ONEDRIVE_MOUNTED_LIBRARIES_MAX,
} from '../../db/schema/onedriveStateBounds';

// ============================================
// Enrollment
// ============================================

const DEVICE_ROLES = [
  'workstation', 'server', 'printer', 'router', 'switch',
  'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'
] as const;

// Orthogonal virtualization attribute (issue #1387). Kept in sync with the
// agent's classify.go virtualizationMarkers and shared VIRTUALIZATION_PLATFORMS.
// A value outside this set is dropped (heartbeat) / rejected (enroll) rather
// than persisted, so an unrecognized platform never lands in the column.
const VIRTUALIZATION_PLATFORMS = [
  'vmware', 'hyperv', 'virtualbox', 'qemu', 'kvm', 'xen', 'bochs', 'parallels'
] as const;

const desktopAccessReasonSchema = z.enum([
  'missing_permission',
  'missing_entitlement',
  'helper_not_connected',
  'virtual_display_unavailable',
  'unsupported_os',
  'manual_install',
  'no_display_session',
  'wayland_unsupported',
  'x11_connect_failed',
  'x11_auth_failed',
]);

// #9593: device_hardware.product_sku is varchar(100). One odd firmware string must
// not fail the whole hardware report on a Postgres length error, and a cut-off
// product number would misdirect a warranty lookup, so it is dropped instead.
const productSkuField = z.string().transform((value) => {
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 100 ? trimmed : undefined;
}).optional();

/**
 * `systemUuid` on enroll and on the hardware report (#8318 §7.2). Tolerant: a
 * value of any shape never fails the request. Absent stays `undefined` (the
 * stored value is left alone); present is normalized with the agent's rules,
 * and a rejected value (malformed, a placeholder, not a string) becomes
 * `null`, which is stored as NULL.
 */
export const systemUuidField = z
  .unknown()
  .optional()
  .transform((value): string | null | undefined =>
    value === undefined ? undefined : normalizeSystemUuid(typeof value === 'string' ? value : null));

/**
 * An optional informational string stored in a varchar(max) column: a longer
 * value is dropped (stored as absent) rather than failing the whole request on
 * a Postgres length error, the productSku rule above. Measured in characters
 * (code points), as the column counts them, not UTF-16 units.
 */
const fitsColumn = (max: number) =>
  z
    .string()
    .transform((value) => (value.length <= max || Array.from(value).length <= max ? value : undefined))
    .optional();

// Enrollment is unauthenticated until the key is checked, so every free-text
// field is bounded by what its column holds (devices.hostname varchar(255),
// os_version 100, architecture 20, agent_version 50; device_hardware and
// device_network as noted). The key and secret are only hashed; 256 is four
// times the length of a generated one.
export const enrollSchema = z.object({
  enrollmentKey: z.string().min(1).max(256),
  enrollmentSecret: z.string().min(1).max(256).optional(),
  hostname: z.string().min(1).max(255),
  osType: z.enum(['windows', 'macos', 'linux']),
  osVersion: z.string().min(1).max(100),
  architecture: z.string().min(1).max(20),
  agentVersion: z.string().min(1).max(50),
  deviceRole: z.enum(DEVICE_ROLES).optional(),
  isVirtual: z.boolean().optional(),
  virtualizationPlatform: z.enum(VIRTUALIZATION_PLATFORMS).optional(),
  hardwareInfo: z.object({
    cpuModel: fitsColumn(255),
    cpuCores: z.number().int().optional(),
    cpuThreads: z.number().int().optional(),
    ramTotalMb: z.number().int().optional(),
    diskTotalGb: z.number().int().optional(),
    serialNumber: fitsColumn(100),
    productSku: productSkuField,
    manufacturer: fitsColumn(255),
    model: fitsColumn(255),
    motherboardManufacturer: fitsColumn(255),
    motherboardProduct: fitsColumn(255),
    motherboardVersion: fitsColumn(255),
    biosVersion: fitsColumn(100),
    gpuModel: fitsColumn(255),
    systemUuid: systemUuidField,
  }).optional(),
  networkInfo: z.array(z.object({
    // device_network.interface_name is text; 1024 caps the request without
    // refusing a long adapter alias.
    name: z.string().max(1024),
    mac: fitsColumn(64),
    ip: fitsColumn(45),
    isPrimary: z.boolean().optional()
  })).max(100).optional(),
  // #8318 wave 1b — the capabilities a new install declares at enrollment.
  // Only the rebind protocol so far: enroll records it, because a freshly
  // enrolled install is exactly the device a reattach makes the SOURCE (§6.2).
  // Same tolerant contract as the heartbeat's securityCapabilities: a
  // malformed value drops this field alone and never fails the enrollment.
  securityCapabilities: z.object({
    rebindProtocolVersion: z.number().int().optional().catch(undefined),
  }).optional().catch(undefined),
});

// ============================================
// Heartbeat
// ============================================

// Tolerant heartbeat schema (Layer A bulletproofing).
//
// Optional informational fields are wrapped with `.catch(undefined)` so that
// a malformed/oversized value drops silently instead of 400-ing the entire
// heartbeat. Critical fields (status, agentVersion, top-level metrics core,
// role, etc.) remain strict — those are real assertions about the agent
// contract.
//
// For arrays of optional inner records (currentIPs, changedIPs, removedIPs,
// interfaceStats), one bad element collapses the whole array via
// `.catch(undefined)` rather than rejecting the heartbeat. The server keeps
// treating an absent IP-history update as "no change this beat."
//
// History: an earlier helper-window incident saw Windows pseudo-interfaces
// emit MACs > 17 chars, which (pre-fix) rejected the entire payload and
// flipped endpoints to "offline" even though the agent was running fine.
// Tolerance here is the systemic fix for that whole class of bug.

const ipEntrySchema = z.object({
  interfaceName: z.string().min(1).max(100),
  ipAddress: z.string().trim().max(45).refine(
    (value) => {
      const withoutZone = value.includes('%') ? value.slice(0, Math.max(value.indexOf('%'), 0)) : value;
      return isIP(withoutZone) !== 0;
    },
    { message: 'Invalid IP address format' }
  ),
  ipType: z.enum(['ipv4', 'ipv6']).optional().catch(undefined),
  assignmentType: z.enum(['dhcp', 'static', 'vpn', 'link-local', 'unknown']).optional().catch(undefined),
  // Standard MAC is 17 chars (XX:XX:XX:XX:XX:XX), but Windows pseudo-
  // interfaces (ISATAP, Teredo, etc.) report longer EUI-64 / tunnel forms
  // up to ~53 chars. Accept anything reasonable to avoid rejecting the
  // whole heartbeat over an informational field.
  macAddress: z.string().max(64).optional().catch(undefined),
  subnetMask: z.string().max(45).optional().catch(undefined),
  gateway: z.string().max(45).optional().catch(undefined),
  dnsServers: z.array(z.string().max(45)).max(8).optional().catch(undefined)
});

// v4's z.number().int() rejects integers above 2^53 (Number.MAX_SAFE_INTEGER);
// the agent's cumulative uint64 counters (byte and packet totals from gopsutil)
// exceed that on busy/long-uptime hosts (v3 .int() had no magnitude cap, and the
// DB columns are bigint). Keep v3 semantics — integer-valued, any magnitude — so
// large counters aren't silently dropped. Fractional values still fail the refine
// and negatives fail .min(0), so bad input is caught either way.
const uint64Counter = z.number().min(0).refine(Number.isInteger, 'expected integer');

// The largest epoch-ms a JS Date can hold; past it toISOString throws.
const MAX_DATE_MS = 8_640_000_000_000_000;

const agentHealthStateSchema = z.enum(['healthy', 'warning', 'error', 'unknown']);
const agentHealthComponentSchema = z.object({
  state: agentHealthStateSchema,
  reason: z.string().max(512).optional(),
}).strict();
const agentHealthComponentsSchema = z.record(
  z.string().min(1).max(100),
  agentHealthComponentSchema,
).superRefine((components, ctx) => {
  if (Object.keys(components).length > 100) {
    ctx.addIssue({
      code: z.ZodIssueCode.too_big,
      maximum: 100,
      inclusive: true,
      origin: 'object',
      message: 'Too many health components',
    });
  }
});

const agentHealthObservationWireV1Schema = z.object({
  schemaVersion: z.literal(1),
  deviceId: z.string().uuid().optional(),
  agentVersion: z.string().min(1).max(64),
  overall: agentHealthStateSchema,
  metricsAvailable: z.boolean().nullable(),
  components: agentHealthComponentsSchema,
  observedAt: z.string().datetime({ offset: true }),
}).strict();

// #8382 — the closed set of reasons an agent refuses a signed identity
// assertion (agent/internal/heartbeat/identity_sync.go):
// - env_override: it gave up, and BREEZE_ORG_ID / BREEZE_SITE_ID are set in
//   its environment, which override agent.yaml on every start.
// - gave_up: restarting did not apply the identity, so it stopped trying for
//   the life of the process.
// - unpinned_key: the assertion is signed by a key it never pinned.
// - invalid: the assertion did not verify for any other lasting reason.
// Agents before #8623 also sent gave_up (or env_override, with those variables
// set) when they could not write their restart marker; newer agents retry that
// write and report nothing, since a local write failure is not a refusal.
export const IDENTITY_ASSERTION_REJECTION_CODES = ['env_override', 'gave_up', 'unpinned_key', 'invalid'] as const;

export const identityAssertionRejectionSchema = z.object({
  code: z.enum(IDENTITY_ASSERTION_REJECTION_CODES),
  orgId: z.string().uuid(),
  siteId: z.string().uuid(),
}).strict();

export type IdentityAssertionRejection = z.infer<typeof identityAssertionRejectionSchema>;

export const heartbeatSchema = z.object({
  // Version/shape failures are report-local and must not reject the heartbeat.
  networkContextV1: z.unknown().optional(),
  networkContextReset: z.unknown().optional(),
  // Learned networks (#12369, contract C1). Parsed report-locally by services/learnedNetworks/ingest;
  // absent = no change, so a beat without it never clears anything.
  networkAttachmentsV1: z.unknown().optional(),
  // #8608 — log-shipping health. z.unknown() so a malformed object can never
  // reject the beat; services/logShippingHealth.parseLogShipping strict-parses
  // it separately (a bad value is `invalid`, never coerced to a healthy zero).
  logShipping: z.unknown().optional(),
  // #8620 — watchdog install health. OPTIONAL (old agents omit it) and
  // z.unknown() so a malformed object can never reject the beat;
  // services/watchdogInstallHealth.parseWatchdogInstall strict-parses it
  // separately (a bad value is `invalid`: no state change, never coerced).
  watchdogInstall: z.unknown().optional(),
  // #8868 — control-plane block episode. OPTIONAL (old agents omit it) and
  // z.unknown() so a malformed object can never reject the beat;
  // services/controlPlaneBlockHealth.parseControlPlaneBlock strict-parses it
  // separately (a bad value is `invalid`: no change, never clears).
  controlPlaneBlock: z.unknown().optional(),
  metrics: z.object({
    cpuPercent: z.number(),
    ramPercent: z.number(),
    ramUsedMb: z.number().int(),
    diskPercent: z.number(),
    diskUsedGb: z.number(),
    diskActivityAvailable: z.boolean().optional().catch(undefined),
    diskReadBytes: uint64Counter.optional().catch(undefined),
    diskWriteBytes: uint64Counter.optional().catch(undefined),
    diskReadBps: z.number().int().min(0).optional().catch(undefined),
    diskWriteBps: z.number().int().min(0).optional().catch(undefined),
    diskReadOps: z.number().int().min(0).optional().catch(undefined),
    diskWriteOps: z.number().int().min(0).optional().catch(undefined),
    networkInBytes: uint64Counter.optional().catch(undefined),
    networkOutBytes: uint64Counter.optional().catch(undefined),
    bandwidthInBps: z.number().int().min(0).optional().catch(undefined),
    bandwidthOutBps: z.number().int().min(0).optional().catch(undefined),
    // Stored as-is in device_metrics.interface_stats once per beat, so the
    // name carries a bound; an over-long one drops the array (tolerant
    // contract above), never the beat.
    interfaceStats: z.array(z.object({
      name: z.string().min(1).max(256),
      inBytesPerSec: z.number().int().min(0),
      outBytesPerSec: z.number().int().min(0),
      inBytes: uint64Counter,
      outBytes: uint64Counter,
      inPackets: uint64Counter,
      outPackets: uint64Counter,
      inErrors: uint64Counter,
      outErrors: uint64Counter,
      speed: z.number().int().min(0).optional().catch(undefined)
    })).max(100).optional().catch(undefined),
    processCount: z.number().int().optional().catch(undefined)
  }).optional(),
  metricsAvailable: z.boolean().optional().catch(undefined),
  // Self-health is independent from reachability. Old maps, malformed values,
  // and future schema versions are dropped locally so they can never reject
  // an otherwise valid heartbeat.
  healthStatus: agentHealthObservationWireV1Schema.optional().catch(undefined),
  status: z.enum(['ok', 'warning', 'error']),
  agentVersion: z.string(),
  helperVersion: z.string().max(20).optional().catch(undefined),
  // Caller verification readiness (#6354 W02): console logins whose Assist
  // helper can render the card right now. Telemetry, not authorization; a
  // malformed report degrades to "absent" (readiness cleared), never a 400.
  helperCapabilities: z.object({
    callerVerify: z.boolean(),
    usernames: z.array(z.string().min(1).max(255)).max(32),
    // #10190 W02 — what the console session's renderer advertised at its live
    // IPC auth (`kinds` may be [], a W02 renderer advertises none). The
    // shared contract schema (non-strict, so a newer agent's additive key is
    // stripped, not fatal). Telemetry only: a malformed block drops to
    // absent on its own, never the readiness beside it or the beat.
    promptHost: promptHostTelemetrySchema.optional().catch(undefined),
  }).optional().catch(undefined),
  // #8869 — Encrypted Client Hello telemetry. Both are informational counters
  // only (no DB column): a malformed value drops to absent, never a 400.
  echActive: z.boolean().optional().catch(undefined),
  filterSignatureSeenAt: z.string().datetime({ offset: true }).optional().catch(undefined),
  // #6925 — Breeze Assist install problem the agent is stuck on (e.g.
  // 'awaiting_server_offer'). Omitted when there is none, and the route reads
  // absence as "healthy, clear it". A present but malformed value therefore
  // becomes 'unrecognized' rather than undefined: it never rejects the beat,
  // and it never silently clears a real stored issue.
  helperInstallIssue: z.string().max(50).regex(/^[a-z][a-z0-9_]*$/).optional().catch('unrecognized'),
  // Installed watchdog version, reported by the MAIN agent in its normal
  // heartbeat (#1802) so devices.watchdog_version stays fresh after a watchdog
  // recovers to monitoring — previously only watchdog FAILOVER heartbeats wrote
  // it, leaving the dashboard stale and the server re-sending watchdogUpgradeTo.
  watchdogVersion: z.string().max(20).optional().catch(undefined),
  // Installed breeze-backup version, reported by the agent so
  // devices.backup_version stays fresh (mirrors watchdogVersion above).
  backupVersion: z.string().max(20).optional().catch(undefined),
  // Brokered storage-read protocol of the INSTALLED backup helper (the helper
  // reports it via --protocol-info). Top-level, not part of
  // securityCapabilities. A number is the helper's answer; an explicit null
  // means the agent's probe got no answer (unknown, see
  // services/backupHelperProtocols.ts); absent is an older agent (read as 0).
  // Tolerant: anything else malformed reads as absent.
  backupReadProtocolVersion: z.number().int().nullable().optional().catch(undefined),
  // Snapshot integrity and storage write protocols of the same installed
  // helper. Same contract.
  backupIntegrityProtocolVersion: z.number().int().nullable().optional().catch(undefined),
  backupWriteProtocolVersion: z.number().int().nullable().optional().catch(undefined),
  // Hyper-V checkpoint backup capability of the same helper (#13125 W05a).
  // Its own field, not a write protocol bump: an older server strips it (this
  // schema drops unknown keys) and keeps reading write protocol 2. Same
  // number / absent contract; an explicit null differs: it clears the stored
  // value instead of keeping it (hypervCheckpointProtocolColumnWrite).
  backupHypervCheckpointProtocolVersion: z.number().int().nullable().optional().catch(undefined),
  backupSeedProtocolVersion: z.number().int().nullable().optional().catch(undefined),
  backupSeedAutoSlice: z.boolean().optional().catch(undefined),
  backupManifestProtocolVersion: z.number().int().nullable().optional().catch(undefined),
  // partialRecord: zod 4's z.record with enum keys requires every key, and the
  // agent leaves out components that are not installed.
  rollbackComponentVersions: z.partialRecord(
    z.enum(['agent', 'helper', 'user-helper', 'watchdog', 'backup']),
    z.string().min(1).max(20),
  ).optional().catch(undefined),
  // #2288 — the control-plane base URL the agent used for this heartbeat.
  serverUrl: z.string().max(512).optional().catch(undefined),
  ipHistoryUpdate: z.object({
    deviceId: z.string().optional().catch(undefined),
    currentIPs: z.array(ipEntrySchema).max(100).nullish().catch(undefined),
    changedIPs: z.array(ipEntrySchema).max(100).nullish().catch(undefined),
    removedIPs: z.array(ipEntrySchema).max(100).nullish().catch(undefined),
    detectedAt: z.string().datetime({ offset: true }).optional().catch(undefined)
  }).optional().catch(undefined),
  pendingReboot: z.boolean().optional().catch(undefined),
  // Scheduled-restart status from the agent's RebootManager (#3207 W5).
  //
  // THREE-WAY on purpose, and the server persists each case differently:
  //   absent  -> no news. A pre-#3207 agent omits the key entirely and must
  //              never wipe the console's view of a live schedule.
  //   null    -> news: nothing is scheduled any more (cancelled, or the
  //              restart already fired). Clears the stored columns.
  //   object  -> the current schedule.
  // `.nullish()` (not `.optional()`) is what keeps null distinguishable from
  // absent; the outer `.catch(undefined)` degrades a malformed snapshot to
  // "no news" rather than 400-ing a heartbeat over an informational field.
  //
  // `scheduledAt` is the only REQUIRED member: it is the anchor of the whole
  // snapshot, so a bad timestamp must invalidate the object rather than store
  // a restart with no time. Every other member degrades to undefined (stored
  // NULL) independently.
  rebootStatus: z.object({
    scheduledAt: z.string().datetime({ offset: true }),
    deadline: z.string().datetime({ offset: true }).optional().catch(undefined),
    // Bounded pattern rather than a hard enum. The agent echoes back whatever
    // `source` the server put on the schedule_reboot command ('patch_job',
    // 'maintenance_window', or the agent's own 'manual' default), so an enum
    // here would silently drop the ENTIRE snapshot the first time a new
    // server-side producer ships ahead of an API deploy — and it would buy no
    // provenance anyway, since a compromised agent can claim any allowed
    // value. The console maps known tokens to localized labels and falls back
    // to a generic label for anything else, so this is never rendered raw.
    // Width matches devices.reboot_source varchar(32).
    source: z.string().regex(/^[a-z0-9_]{1,32}$/).optional().catch(undefined),
    // Upper bound mirrors MAX_REBOOT_DEFERRALS in services/patchRebootHandler
    // (10) — inlined rather than imported to keep this schema module free of
    // the db-touching service graph. The devices CHECK constraints deliberately
    // enforce only non-negativity, so raising that ceiling later is an API-side
    // change, not a migration.
    deferralsUsed: z.number().int().min(0).max(10).optional().catch(undefined),
    maxDeferrals: z.number().int().min(0).max(10).optional().catch(undefined),
    // #10190 W05 — the most recent decision the person at the keyboard made
    // on the restart prompt. The agent re-sends it on every beat while the
    // restart stays scheduled, so it is an audit INPUT (deduped per
    // atUnixMs in services/rebootUserActionAudit.ts), never a stored column.
    // A malformed value degrades to undefined on its own: it must never fail
    // the heartbeat or drop the schedule it rides on.
    lastUserAction: z.object({
      action: z.enum(['postponed', 'restart_now']),
      atUnixMs: z.number().int().nonnegative().max(MAX_DATE_MS),
      renderer: z.enum(['assist', 'native', 'headless']),
    }).optional().catch(undefined),
  }).nullish().catch(undefined),
  // #12833 — a pending restart the agent's restore did not perform. Re-sent on
  // every beat for 24 h; an audit INPUT deduped per atUnixMs
  // (services/rebootUserActionAudit.ts), never a stored column.
  rebootDropped: z.object({
    reason: z.enum(['expired', 'audit_log_disabled']),
    scheduledAt: z.string().datetime({ offset: true }),
    atUnixMs: z.number().int().nonnegative().max(MAX_DATE_MS),
  }).optional().catch(undefined),
  lastUser: z.string().max(255).optional().catch(undefined),
  uptime: z.number().int().min(0).optional().catch(undefined),
  deviceRole: z.enum(DEVICE_ROLES).optional().catch(undefined),
  isVirtual: z.boolean().optional().catch(undefined),
  virtualizationPlatform: z.enum(VIRTUALIZATION_PLATFORMS).optional().catch(undefined),
  hostname: z.string().min(1).max(255).optional().catch(undefined),
  osVersion: z.string().min(1).max(255).optional().catch(undefined),
  osBuild: z.string().max(255).optional().catch(undefined),
  tccPermissions: z.object({
    screenRecording: z.boolean(),
    accessibility: z.boolean(),
    fullDiskAccess: z.boolean(),
    remoteDesktop: z.boolean().nullable().optional().catch(undefined),
    checkedAt: z.string().datetime({ offset: true }),
  }).optional().catch(undefined),
  desktopAccess: z.object({
    mode: z.enum(['user_session', 'login_window', 'unavailable']),
    loginUiReachable: z.boolean(),
    virtualDisplayReady: z.boolean(),
    reason: desktopAccessReasonSchema.nullable().optional().catch(undefined),
    remoteDesktopPermission: z.boolean().nullable().optional().catch(undefined),
    checkedAt: z.string().datetime({ offset: true }),
  }).optional().catch(undefined),
  isHeadless: z.boolean().optional().catch(undefined),
  // Resolved helper spawn mode ("always-on" | "on-demand"), reported once the
  // agent's lifecycle manager has classified the host as an RD Session Host or
  // not. An unrecognized value degrades to undefined (.catch) rather than
  // 400-ing the heartbeat — old/new agent skew must never break check-ins.
  helperLifecycleMode: z.enum(['always-on', 'on-demand']).optional().catch(undefined),
  // Current-state power/battery telemetry (#2142). Informational — a bad value
  // drops the whole battery object (.catch) rather than 400-ing the heartbeat.
  battery: z.object({
    present: z.boolean(),
    percent: z.number().min(0).max(100).optional().catch(undefined),
    chargingState: z.enum(['charging', 'discharging', 'full', 'not_charging', 'unknown']).optional().catch(undefined),
    pluggedIn: z.boolean().optional().catch(undefined),
    timeRemainingMinutes: z.number().int().min(0).optional().catch(undefined),
    timeToFullMinutes: z.number().int().min(0).optional().catch(undefined),
  }).optional().catch(undefined),
  // Agent's own Go runtime memory gauges (#2389). Informational — a bad value
  // drops the whole object (.catch) rather than 400-ing the heartbeat.
  // Persisted into device_metrics.custom_metrics so fleet-wide agent memory
  // leaks are visible without shell access to the device.
  agentRuntime: z.object({
    heapAllocBytes: uint64Counter,
    heapInuseBytes: uint64Counter,
    heapReleasedBytes: uint64Counter,
    sysBytes: uint64Counter,
    numGc: z.number().int().min(0),
    goroutines: z.number().int().min(0),
    // Worker-pool wedge gauges (#2400): commands currently executing on the
    // pool and how many are overdue past their in-flight watchdog tier.
    // Per-field optional + .catch so agents predating #2400 (which omit
    // them) don't lose the whole agentRuntime object.
    commandsInFlight: z.number().int().min(0).optional().catch(undefined),
    commandsOverdue: z.number().int().min(0).optional().catch(undefined),
  }).optional().catch(undefined),
  role: z.enum(['agent', 'watchdog']).optional(),
  // The watchdog sends one of a few short state names (CONNECTING ... FAILOVER);
  // the value is stored in the restart log row and its dedupe signature.
  watchdogState: z.string().max(64).optional().catch(undefined),
  // Watchdog-only: 24h restart accounting for the main agent (#799 Layer B).
  // Optional informational fields, so they tolerate a bad/oversized value
  // (drop it) rather than 400-ing the whole heartbeat.
  mainAgentRestartCount24h: z.number().int().min(0).max(10_000).optional().catch(undefined),
  mainAgentLastRestartAt: z.string().datetime({ offset: true }).optional().catch(undefined),
  flapDetected: z.boolean().optional().catch(undefined),
  osType: z.string().optional().catch(undefined),
  // Each list, map and string below is bounded (db/schema/onedriveStateBounds.ts, where
  // the bounds and what shipped agents send are written down). A map or list over
  // its bound, of another shape, or sent as null degrades alone (.nullable().catch(null))
  // and is stored as JSON null (unknown; its stored count is NULL); an absent one
  // takes its empty default. The rest of the state is stored.
  onedriveDeviceState: z.object({
    signedIn: z.boolean(),
    oneDriveVersion: z.string().max(64).optional().catch(undefined),
    filesOnDemandOn: z.boolean(),
    kfmFolderStates: z.record(z.string().max(ONEDRIVE_KFM_FOLDER_NAME_MAX), z.string().max(ONEDRIVE_KFM_STATE_MAX))
      .refine((folders) => Object.keys(folders).length <= ONEDRIVE_KFM_FOLDERS_MAX)
      .default({}).nullable().catch(null),
    mountedLibraries: z.array(z.string().max(ONEDRIVE_LIBRARY_STRING_MAX)).max(ONEDRIVE_MOUNTED_LIBRARIES_MAX).default([]).nullable().catch(null),
    entitledLibraries: z.array(z.string().max(ONEDRIVE_LIBRARY_STRING_MAX)).max(ONEDRIVE_ENTITLED_LIBRARIES_MAX).default([]).nullable().catch(null),
    // Cap mirrored by the agent (onedrivehelper_windows.go readDeviceState) —
    // lowering it silently degrades reports from already-shipped agents. The
    // field-level .catch([]) means a violating value (17+ UPNs, oversized
    // string, non-array) drops ONLY the UPNs, not the whole device-state block.
    signedInUpns: z.array(z.string().max(320)).max(16).default([]).catch([]),
    driftEntries: z.array(
      z.record(z.string().max(ONEDRIVE_DRIFT_KEY_MAX), z.string().max(ONEDRIVE_DRIFT_VALUE_MAX))
        .refine((entry) => Object.keys(entry).length <= ONEDRIVE_DRIFT_ENTRY_KEYS_MAX),
    ).max(ONEDRIVE_DRIFT_ENTRIES_MAX).default([]).nullable().catch(null),
  }).optional().catch(undefined),
  // Wave 6 Task 4 (security remediation) — outbound-network-policy capability
  // handshake. Old agents omit this object entirely; a capable agent sends
  // `{"outboundNetworkPolicyVersion":1}`. Informational — a bad field drops
  // independently rather than 400-ing the heartbeat, since the route treats
  // every omitted/unrecognized value as capability zero anyway.
  containment: z.object({ networkIsolation: networkIsolationReportSchema.optional().catch(undefined) }).optional().catch(undefined),
  securityCapabilities: z.object({
    networkIsolationVersion: z.number().int().min(0).optional().catch(undefined),
    networkIsolationMechanism: z.enum(ISOLATION_MECHANISMS).optional().catch(undefined),
    networkIsolationUnsupportedReason: truncated(1000).optional().catch(undefined),
    networkIsolationReady: z.boolean().optional().catch(undefined),
    networkIsolationDeadMan: z.boolean().optional().catch(undefined),

    outboundNetworkPolicyVersion: z.number().int().optional().catch(undefined),
    // #3409 PR4 — encrypted secret-env delivery. Same informational contract:
    // a bad value drops the field rather than 400-ing the heartbeat, since the
    // route treats anything other than exactly 1 as "not capable" anyway.
    scriptSecretEnvVersion: z.number().int().optional().catch(undefined),
    // Device-control capability claims are tolerant informational fields.
    // Each malformed field drops independently without rejecting the beat.
    peripheralPolicyProtocolVersion: z.number().int().optional().catch(undefined),
    rollbackProtocolVersion: z.number().int().optional().catch(undefined),
    pamLifetimeProtocolVersion: z.number().int().optional().catch(undefined),
    pamReconciliationResetProtocolVersion: z.number().int().optional().catch(undefined),
    // #8928: PAM outcome notices (pam_request_notify). Same tolerant contract.
    pamUserNotifyProtocolVersion: z.number().int().optional().catch(undefined),
    // Revocation lease (fail-closed desktop session revalidation). Same
    // tolerant contract: a malformed value drops this field alone, since the
    // route treats anything other than exactly 1 as "not capable".
    revocationLeaseProtocolVersion: z.number().int().optional().catch(undefined),
    desktopFenceProtocolVersion: z.number().int().optional().catch(undefined),
    // The agent also honours the start fence on the WebSocket desktop fallback
    // (desktop_stream_start). Accepted and parsed only — not recorded and not
    // gated on yet, so a later server can require it on that path without
    // another agent release. Same tolerant contract as its siblings.
    desktopWsFenceProtocolVersion: z.number().int().optional().catch(undefined),
    // Consent/notification prompt capability. Same tolerant contract: a
    // malformed value drops this field alone rather than rejecting the beat.
    consentPromptProtocolVersion: z.number().int().optional().catch(undefined),
    // #3834 workload inventory capability. Same tolerant contract: a malformed
    // value drops this field alone rather than rejecting the beat.
    workloadInventoryProtocolVersion: z.number().int().optional().catch(undefined),
    // #8317 — the agent verifies a signed identity assertion and adopts the
    // row's org/site. Same tolerant contract. 1 = v1 assertions; 2 or later =
    // v2, which adds the ownership epoch (#8206); anything else means no
    // assertion is sent.
    identitySyncProtocolVersion: z.number().int().optional().catch(undefined),
    // #8616 — the agent honours the response's `retainState` list. Parse-only
    // (never persisted): the beat being answered is the only source of truth.
    // Same tolerant contract; anything but exactly 1 gets the legacy payload.
    retainStateProtocolVersion: z.number().int().optional().catch(undefined),
    // #10190 W03 — the agent caches the response's `promptIdentity` block (the
    // MSP name, colour and logo metadata drawn on every device prompt) and
    // fetches the logo from GET /:id/prompt-identity/logo. Parse-only, never
    // persisted. Support contact is negotiated independently.
    promptIdentityProtocolVersion: z.number().int().positive().optional().catch(undefined),
    promptIdentitySupportVersion: z.number().int().positive().optional().catch(undefined),
    promptIdentityTrayIconVersion: z.number().int().positive().optional().catch(undefined),
    // #13240 — the agent can deliver a per-person Assist credential to a
    // capable Assist build. Same tolerant contract; anything but exactly 1 is 0.
    assistPrincipalProtocolVersion: z.number().int().optional().catch(undefined),
    // #13240 W08: the agent forwards assistRevisions to the owning Assist sessions.
    // Parse-only, never persisted. Exactly 1 requests the revision block.
    assistRevisionsProtocolVersion: z.number().int().optional().catch(undefined),
    // #8318 wave 1b — the bounded rebind (reinstall reattach, §6.2). Recorded
    // non-sticky on every main and parked beat; 1 makes the device eligible to
    // be the source of a reattach and to receive the signed `rebind`
    // directive. Same tolerant contract as its siblings.
    rebindProtocolVersion: z.number().int().optional().catch(undefined),
    pamReconciliation: z.object({
      unresolvedCount: z.number().int().nonnegative(),
      quarantinedCount: z.number().int().nonnegative(),
      awaitingAcknowledgementCount: z.number().int().nonnegative(),
      receivedObservationPendingCount: z.number().int().nonnegative().optional(),
      blockingReason: z.enum([
        'resolver_unavailable',
        'binding_unresolved',
        'enqueue_failed',
        'acknowledgement_unavailable',
        'quarantined',
        'outbox_unreadable',
        'received_observation_transport',
      ]).refine((value) => value.length <= 64).optional(),
    }).optional().catch(undefined),
  }).optional().catch(undefined),
  // #8317 — the identity the agent holds in agent.yaml, and a per-beat nonce
  // the signed identity assertion must echo. Compared with the row so a moved
  // device can be sent one. Informational: a malformed value drops the field
  // and the beat proceeds without an assertion.
  reportedIdentity: z.object({
    deviceId: z.string().uuid(),
    orgId: z.string().uuid(),
    siteId: z.string().uuid(),
    nonce: z.string().regex(/^[0-9a-f]{32}$/),
    // #8206 — the PAM ownership epoch whose identity the agent loaded (v2
    // agents; absent until it has received one). Its own catch: a malformed
    // epoch drops this field alone, never the identity sync above.
    ownershipEpoch: z.number().int().positive().max(2_147_483_647).optional().catch(undefined),
  }).optional().catch(undefined),
  // #8382 — why the agent refused the last identity assertion, and the
  // org/site that assertion named. The server stops signing for that target
  // for a while instead of signing one every beat. Same tolerant contract: a
  // malformed value drops this field alone and the server signs as before.
  identityAssertionRejection: identityAssertionRejectionSchema.optional().catch(undefined),
  // Signed rollback progress is informational and restart-resend safe. A
  // malformed optional observation must never take the ordinary heartbeat
  // offline; the server simply withholds an acknowledgement for that value.
  rollbackObservation: z.object({
    schemaVersion: z.literal(1),
    observationId: z.string().regex(/^[a-f0-9]{64}$/),
    rollbackId: z.string().uuid(),
    deviceId: z.string().uuid(),
    phase: z.enum([
      'received',
      'downloaded',
      'verified',
      'staged',
      'swapped',
      'restart_requested',
      'healthy',
      'failed',
      'recovered',
    ]),
    currentVersion: z.string().min(1).max(100),
    componentVersions: z.record(z.string().min(1).max(64), z.string().min(1).max(100)),
    observedAt: z.string().datetime({ offset: true }),
    errorCode: z.string().min(1).max(128).regex(/^[a-z0-9_]+$/).optional().catch(undefined),
  }).optional().catch(undefined),
  // #12321 — the agent's BitLocker restart events, at most 20 per beat. Each
  // item is validated on its own by services/restartBitLockerEvents.ts, so a
  // malformed event with a readable id is acknowledged with a rejection
  // receipt instead of blocking the agent's queue. A malformed array drops
  // this field alone; the agent resends.
  restartBitLockerEvents: z.array(z.unknown()).max(20).optional().catch(undefined),
  // Migration-banner Task 2 — self-reported install edition + whether the
  // agent believes it needs to migrate hosted↔self-host. Since #4072 this is
  // NOT merely informational: a reported edition is the capability signal
  // that gates update-offer delivery (agentAcceptsServedEdition), and a
  // value swallowed here makes the agent look silent — which on a hosted
  // server means offers are withheld from a ≥0.105.0 build. The .catch is
  // still correct (a future third edition must degrade to "silent", not
  // 400 the heartbeat), but changes here are offer-load-bearing.
  agentEdition: z.enum(['hosted', 'self-host']).optional().catch(undefined),
  migrationRequired: z.boolean().optional().catch(undefined),
  // Bare-metal recovery W04a: the rebuild engine leaves a marker on the
  // restored disk; the agent sends it until the server acknowledges the
  // check-in (recoveryMarkerAck: true in the response), then deletes it.
  recoveryMarker: z.object({
    recoveryId: z.string().uuid(),
    nonce: z.string().regex(/^[0-9a-f]{64}$/),
  }).optional().catch(undefined),
});

// ============================================
// Process Samples
// ============================================

export const processSampleSchema = z.object({
  timestamp: z.string().datetime(),
  processes: z.array(z.object({
    name: z.string().min(1).max(256),
    pid: z.number().int().min(0),
    cpu: z.number().min(0),
    ramMb: z.number().min(0),
    diskBps: z.number().min(0).optional(),
    netBps: z.number().min(0).optional()
  })).max(16)
});

// ============================================
// Commands
// ============================================

/**
 * MAX_COMMAND_RESULT_BYTES bounds the `result` field of an agent command
 * result. It is the TIGHTEST limit anywhere on the agent→server result path —
 * tighter than the 16 MiB agent IPC frame, the agent's 16 MiB WS read limit and
 * the `ws` server's 100 MiB default `maxPayload` — so it, not any of those, is
 * the limit an agent has to bound its payload against.
 *
 * That is not obvious from the agent side, and #3001 is what it costs when it
 * is missed: the backup helper emitted a BackupJob body carrying one
 * `snapshot.files` entry per backed-up file (~522 B each), the agent put that
 * body in `result`, and every backup over ~2,000 files was rejected here. The
 * agent's own tiered degradation was bounding against the 16 MiB IPC frame —
 * far too loose — so it never fired, nothing logged on either side, and the job
 * sat `running` until the stale-backup reaper falsely failed a backup that had
 * in fact succeeded.
 *
 * IT EQUALS THE `stdout`/`stderr` CAPS IN THIS SAME SCHEMA, DELIBERATELY. All
 * three fields ride one message from one authenticated agent, and the old
 * 1 MiB-vs-5 MB split between them was a cause of #3001 rather than an
 * incidental detail: the backup forwarder assigns its run body to `result`
 * instead of `stdout` (agent/internal/heartbeat/heartbeat.go, case
 * TypeBackupResult), so the payload silently inherited a limit five times
 * tighter than the one anyone reasoned about. Keeping the three equal removes
 * the trap. Do not "round" this to 5 * 1024 * 1024 — that would put `result`
 * 242,880 bytes above `stdout` and re-create a smaller version of the same
 * mismatch.
 *
 * Raising it does NOT replace the agent's degradation machinery, which is still
 * what guarantees a terminal status: a 100k-file index is ~52 MB and fits no
 * sane cap. It widens the band in which a snapshot keeps a browsable file index
 * from ~2,000 files to ~9,500.
 *
 * MIRRORED IN GO as `wire.MaxCommandResultBytes`
 * (agent/internal/wire/limits.go). The two are pinned equal by
 * `schemas.commandResult.test.ts` here and `TestMaxCommandResultBytesMatchesServerSchema`
 * there — both assert the literal 5000000 AND cross-parse the other language's
 * declaration, so raising one alone reddens CI on both sides rather than
 * silently re-opening #3001.
 */
export const MAX_COMMAND_RESULT_BYTES = 5_000_000;

/**
 * commandResultResultByteLength returns the encoded size the `result` field
 * will occupy, or null when the value cannot be serialised at all (a cycle, or
 * a throwing toJSON). Exported so the WS layer can report the measured size in
 * its rejection log instead of leaving an operator to guess why a result was
 * refused.
 */
export function commandResultResultByteLength(val: unknown): number | null {
  if (val === undefined || val === null) return 0;
  try {
    const encoded = JSON.stringify(val);
    if (encoded === undefined) return 0;
    return Buffer.byteLength(encoded, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Typed refusal codes an agent may set on a failed command result's
 * `errorCode` (#4026), so the API classifies a failure by meaning instead of by
 * matching the agent's English `error` prose (classifyCommandFailure).
 *
 * MIRRORS agent/internal/wire/errorcodes.go `AllCommandErrorCodes`. Pinned in
 * both directions — schemas.commandResult.test.ts here and
 * TestCommandErrorCodesMatchServerSchema in Go — so a one-sided edit fails CI.
 * Keep one plain string literal per line: the Go test parses this array.
 */
export const AGENT_COMMAND_ERROR_CODES = [
  'path_not_found',
  'path_exists',
  'file_too_large',
  'payload_too_large',
  'path_is_directory',
  'sensitive_path_denied',
  'system_path_denied',
  'top_level_delete_denied',
  'contents_unverifiable',
  'directory_too_large',
  'copy_into_self',
  'trash_metadata_too_large',
  'unsupported_encoding',
  'invalid_argument',
  'scan_in_progress',
  'protected_service',
  // Network-isolation containment (#10088): one per episode failure code, plus
  // the four refusals. Classified by the isolation finalizer (W1b).
  'isolation_unsupported_platform',
  'isolation_mechanism_unavailable',
  'isolation_apply_error',
  'isolation_control_plane_unreachable',
  'isolation_enforcement_not_observed',
  'isolation_not_delivered',
  'isolation_agent_unsupported',
  'isolation_episode_mismatch',
  'isolation_stale_generation',
  'isolation_invalid_spec',
  'isolation_busy',
  // Network guard (#12369): the refusals of a guarded network command, which
  // carry nothing the command found (services/commandResultHandlers.ts).
  'network_mismatch',
  'network_changed',
  // A verification failed on the agent without being started: it waited on
  // the verification lane past a useful run's budget (#11813). Persisted as
  // the verification's reasonCode (routes/backup/verificationScheduled.ts).
  'verification_queue_expired',
  // A software_install began nothing: its maintenance window was over before
  // the first change on the device. The device waits for its next window
  // (services/softwareDeploymentResult.ts). No agent sends it yet.
  'window_passed',
] as const;

export type AgentCommandErrorCode = (typeof AGENT_COMMAND_ERROR_CODES)[number];

const AGENT_COMMAND_ERROR_CODE_SET: ReadonlySet<string> = new Set(AGENT_COMMAND_ERROR_CODES);

export function isAgentCommandErrorCode(value: unknown): value is AgentCommandErrorCode {
  return typeof value === 'string' && AGENT_COMMAND_ERROR_CODE_SET.has(value);
}

/**
 * The eleven statuses an agent can report for a System Restore checkpoint
 * attempt (#4609, W06 #4757; 'interrupted' #9163). Mirrors `Status` in
 * agent/internal/systemrestore/types.go, except 'interrupted': the API accepts
 * it ahead of the agent half of #9163, which adds `StatusInterrupted` (the
 * API must be deployed first). 'requested' is deliberately absent:
 * it is server-only, written at command-creation time, and an agent claiming
 * it is malformed. Pinned against the shared union and the ledger statuses in
 * restorePointResultSchema.test.ts.
 */
export const RESTORE_POINT_OUTCOME_STATUSES = [
  'created',
  'existing_accepted',
  'skipped_disabled',
  'skipped_definition_only',
  'skipped_no_mutation',
  'unsupported',
  'busy',
  'insufficient_privileges',
  'verification_failed',
  'failed',
  'interrupted',
] as const satisfies ReadonlyArray<RestorePointOutcome['status']>;

const RESTORE_POINT_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
/** The ledger's duration/age/frequency columns are Postgres `integer`. */
const PG_INT4_MAX = 2_147_483_647;

/**
 * The agent's checkpoint outcome, carried under the top-level `restorePoint`
 * key of a command result. Validated INSIDE the ingest step, never at the
 * transport (see `commandResultSchema.restorePoint`). Unknown keys are stripped.
 */
export const restorePointOutcomeSchema = z.object({
  status: z.enum(RESTORE_POINT_OUTCOME_STATUSES),
  // Echo of the server-stamped request id; the ledger column is uuid, so a
  // non-uuid value is rejected here rather than raising 22P02 in the UPDATE.
  requestId: z.string().max(64).regex(RESTORE_POINT_UUID_REGEX),
  // STRING, never a number: Windows sequence numbers are INT64 and exceed the
  // JS safe-integer range, so a numeric field would silently round large values.
  sequenceNumber: z
    .string()
    .regex(/^-?[0-9]{1,20}$/)
    // Zod runs this even after the regex fails, so re-check the shape before
    // BigInt() (which throws on non-decimal input).
    .refine((v) => {
      if (!/^-?[0-9]{1,20}$/.test(v)) return false;
      const n = BigInt(v);
      return n >= INT64_MIN && n <= INT64_MAX;
    }, 'sequenceNumber is outside the int64 range')
    .optional(),
  description: z.string().max(512).optional(),
  message: z.string().max(10_000).optional(),
  // Agent clock; parsed defensively at ingest (the Go agent may send '').
  attemptedAt: z.string().max(64),
  durationMs: z.number().int().min(0).max(PG_INT4_MAX),
  existingPointAgeMinutes: z.number().int().min(0).max(PG_INT4_MAX).optional(),
  frequencyMinutes: z.number().int().min(0).max(PG_INT4_MAX).optional(),
});

// Compile-time: the parsed shape is assignable to the shared wire type.
const _restorePointOutcomeMatchesShared = (o: z.infer<typeof restorePointOutcomeSchema>): RestorePointOutcome => o;
void _restorePointOutcomeMatchesShared;

export type RestorePointOutcomeClassification =
  | { ok: true; outcome: RestorePointOutcome }
  | { ok: false; reason: 'unknown_status' | 'malformed' };

/**
 * Validate a raw agent-supplied `restorePoint` value. Never throws.
 * `unknown_status` is an otherwise-recognisable outcome whose status is not one
 * of the ten (a future agent value, or the server-only 'requested');
 * everything else that fails is `malformed`.
 */
export function classifyRestorePointOutcome(raw: unknown): RestorePointOutcomeClassification {
  const parsed = restorePointOutcomeSchema.safeParse(raw);
  if (parsed.success) {
    // #2434: `message` / `description` are agent-authored free text (a VSS or
    // PowerShell error can embed a path or token). Redacted HERE, at the one
    // parse point, so both consumers -- the stored device_commands result and
    // the ledger row (exported as `included`) -- only ever see redacted text.
    const outcome = parsed.data;
    return {
      ok: true,
      outcome: {
        ...outcome,
        ...(outcome.message !== undefined ? { message: redactSecretsFromOutput(outcome.message) } : {}),
        ...(outcome.description !== undefined ? { description: redactSecretsFromOutput(outcome.description) } : {}),
      },
    };
  }
  const statusIsUnknownString =
    raw !== null &&
    typeof raw === 'object' &&
    typeof (raw as { status?: unknown }).status === 'string' &&
    parsed.error.issues.some((issue) => issue.path.length === 1 && issue.path[0] === 'status');
  return { ok: false, reason: statusIsUnknownString ? 'unknown_status' : 'malformed' };
}

/** The validated outcome, or null when absent/invalid. Never throws. */
export function parseRestorePointOutcome(raw: unknown): RestorePointOutcome | null {
  const classified = classifyRestorePointOutcome(raw);
  return classified.ok ? classified.outcome : null;
}

/**
 * Longest command id an agent may send back. Ids the API issues are a short
 * prefix plus a UUID; the longest agent-made id is `vault-auto-sync-` plus a
 * snapshot id of up to BACKUP_SNAPSHOT_ID_MAX_LENGTH characters. The id becomes
 * part of log lines, database lookups and cache keys, so a frame carrying a
 * longer one is refused at the schema (and on the HTTP result route's path).
 */
export const MAX_AGENT_COMMAND_ID_LENGTH = Math.max(256, 'vault-auto-sync-'.length + BACKUP_SNAPSHOT_ID_MAX_LENGTH);

export const commandResultSchema = z.object({
  status: z.enum(['completed', 'failed', 'timeout']),
  exitCode: z.number().int().optional(),
  stdout: z.string().max(5_000_000).optional(),
  stderr: z.string().max(5_000_000).optional(),
  durationMs: z.number().int().optional(),
  // RFC3339 timestamp captured by the agent at the moment the command's
  // primary work began. Optional for back-compat with pre-startedAt agents,
  // which the server falls back to reconstructing from durationMs.
  startedAt: z.string().datetime().optional(),
  error: z.string().max(10_000).optional(),
  // #4026 typed refusal code. Deliberately a lenient string, NOT
  // z.enum(AGENT_COMMAND_ERROR_CODES): a newer agent may emit a code this API
  // has not learned yet, and rejecting the whole command_result over it would
  // lose the outcome. Unknown codes pass through and the classifier treats
  // them as absent (prose fallback); a malformed value is dropped via
  // `.catch` rather than failing the parse.
  errorCode: z.string().max(64).optional().catch(undefined),
  // #4609 W06: the System Restore checkpoint outcome. Deliberately LENIENT at
  // the transport (same reasoning as errorCode): a newer agent may add a status
  // this API has not learned, and a 400 here would strand a completed patch /
  // script / install. Validated by classifyRestorePointOutcome inside the
  // ingest step, after the terminal compare-and-set.
  restorePoint: z.unknown().optional(),
  // #3525 cancellation marker, mirrored from the agent's CommandResult
  // (`agent/internal/websocket/client.go`, `agent/internal/remote/tools/types.go`).
  // It is the proof `handleScriptResult` needs to close a `cancelling`
  // execution as `cancelled`/`confirmed` when the script's own result beats the
  // cancel ack. Before #10377 neither key was declared, so `z.object` stripped
  // them on both transports and every such race ended `failed`/`unconfirmed`.
  // Lenient like errorCode: a malformed marker is dropped (the result lands on
  // the honest unproven path) rather than failing the parse and losing the
  // outcome. PG_UUID_REGEX because the id is compared against the uuid-typed
  // `cancel_command_id`, where a non-uuid string would raise 22P02.
  cancelled: z.boolean().optional().catch(undefined),
  cancelledByCommandId: z.string().regex(PG_UUID_REGEX).optional().catch(undefined),
  result: z.any().optional().refine(
    (val) => {
      const size = commandResultResultByteLength(val);
      return size !== null && size <= MAX_COMMAND_RESULT_BYTES;
    },
    {
      message:
        `Command result payload exceeds the ${MAX_COMMAND_RESULT_BYTES}-byte \`result\` limit ` +
        '(the agent must degrade the payload before sending — see #3001)'
    }
  )
});

// ============================================
// Security
// ============================================

export const securityProviderValues = [
  'windows_defender',
  'bitdefender',
  'sophos',
  'sentinelone',
  'crowdstrike',
  'malwarebytes',
  'eset',
  'kaspersky',
  'elastic_defend',
  'emsisoft',
  'webroot',
  'withsecure',
  'cylance',
  'trend_micro',
  'other',
  'unknown'
] as const;

export type SecurityProviderValue = (typeof securityProviderValues)[number];

export const securityStatusIngestSchema = z.object({
  provider: z.string().optional(),
  providerVersion: z.string().optional(),
  definitionsVersion: z.string().optional(),
  definitionsDate: z.string().optional(),
  lastScan: z.string().optional(),
  lastScanType: z.string().optional(),
  realTimeProtection: z.boolean().optional(),
  threatCount: z.number().int().min(0).optional(),
  firewallEnabled: z.boolean().optional(),
  encryptionStatus: z.string().optional(),
  encryptionDetails: z.record(z.string(), z.unknown()).optional().refine(
    (val) => !val || JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  ),
  localAdminSummary: z.record(z.string(), z.unknown()).optional().refine(
    (val) => !val || JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  ),
  passwordPolicySummary: z.record(z.string(), z.unknown()).optional().refine(
    (val) => !val || JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  ),
  gatekeeperEnabled: z.boolean().optional(),
  guardianEnabled: z.boolean().optional(),
  windowsSecurityCenterAvailable: z.boolean().optional(),
  avProducts: z.array(
    z.object({
      // Bounded because this array is persisted to security_status.av_products.
      // TRUNCATE, never reject: displayName is raw WMI SecurityCenter2 text, so
      // a `.max()` here would 400 the ENTIRE security-status submission (and,
      // via getSecurityStatusFromResult, silently drop it) for one long vendor
      // name — recurring on every heartbeat until the product name changes.
      // Sibling collectors truncate agent-side for the same reason.
      displayName: z.string().transform((v) => v.slice(0, 200)).optional(),
      provider: z.string().transform((v) => v.slice(0, 100)).optional(),
      realTimeProtection: z.boolean().optional(),
      definitionsUpToDate: z.boolean().optional(),
      productState: z.number().int().optional()
    })
  ).max(50).optional()
});

export type SecurityStatusPayload = z.infer<typeof securityStatusIngestSchema>;

export const recoveryKeysIngestSchema = z.object({
  source: z.enum(['snapshot', 'rotation']),
  keys: z.array(z.object({
    keyType: z.enum(['bitlocker_recovery_password', 'filevault_personal_recovery_key']),
    volumeMount: z.string().max(100).optional(),
    protectorId: z.string().max(100).optional(),
    recoveryKey: z.string().min(8).max(512)
  })).max(50)
});

export type RecoveryKeysIngestPayload = z.infer<typeof recoveryKeysIngestSchema>;

export const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const securityCommandTypes = {
  collectStatus: 'security_collect_status',
  scan: 'security_scan',
  quarantine: 'security_threat_quarantine',
  remove: 'security_threat_remove',
  restore: 'security_threat_restore'
} as const;

export const filesystemAnalysisCommandType = 'filesystem_analysis';
export const sensitiveDataCommandTypes = {
  scan: 'sensitive_data_scan',
  encrypt: 'encrypt_file',
  secureDelete: 'secure_delete_file',
  quarantine: 'quarantine_file'
} as const;

// ============================================
// Management Posture
// ============================================

/**
 * Category keys of the management-posture ingest payload. Single source of
 * truth — reused by the fleet posture report (services/managementPostureReport)
 * to validate the `category` query param before it reaches SQL.
 */
export const MANAGEMENT_POSTURE_CATEGORIES = [
  'mdm', 'rmm', 'remoteAccess', 'endpointSecurity',
  'policyEngine', 'backup', 'identityMfa', 'siem',
  'dnsFiltering', 'zeroTrustVpn', 'patchManagement',
] as const;

export type ManagementPostureCategory = (typeof MANAGEMENT_POSTURE_CATEGORIES)[number];

export const managementPostureIngestSchema = z.object({
  collectedAt: z.string().datetime(),
  scanDurationMs: z.number().int().nonnegative(),
  // v4: z.record(enum, …) is exhaustive; agents report only the categories they
  // detect, so partialRecord preserves the v3 partial-ingest behavior.
  categories: z.partialRecord(
    z.enum(MANAGEMENT_POSTURE_CATEGORIES),
    z.array(z.object({
      name: z.string(),
      version: z.string().optional(),
      status: z.enum(['active', 'installed', 'unknown']),
      serviceName: z.string().optional(),
      details: z.record(z.string(), z.unknown()).optional(),
    }))
  ),
  identity: z.object({
    joinType: z.enum(['hybrid_azure_ad', 'azure_ad', 'on_prem_ad', 'workplace', 'none']),
    azureAdJoined: z.boolean(),
    domainJoined: z.boolean(),
    workplaceJoined: z.boolean(),
    domainName: z.string().optional(),
    tenantId: z.string().optional(),
    mdmUrl: z.string().optional(),
    source: z.string(),
  }),
  errors: z.array(z.string()).max(100).optional(),
});

// ============================================
// Inventory
// ============================================

/** Coerce date strings to valid ISO date (YYYY-MM-DD) or null.
 *  Accepts ISO-8601 datetime or date-only formats. */
const warrantyDateSchema = z.string().max(50).optional()
  .transform((val) => {
    if (!val) return undefined;
    const d = new Date(val);
    if (isNaN(d.getTime())) return undefined;
    // Return date portion only (YYYY-MM-DD) for Postgres date columns
    return d.toISOString().slice(0, 10);
  });

/**
 * One entitlement from an agent collector (#5511 W01, D10). HP CMSL reports N
 * of these per device out of `HP_Entitlements`; the macOS plist collector
 * reports none and keeps using the flat `coverageType` fields below.
 *
 * `provider` is deliberately NOT part of the wire shape. The server derives it
 * from `source` (`warrantyEntitlementProviderForSource`): an agent that could
 * name the vendor could label HP coverage as Apple. `z.object` strips it
 * silently, and the schema test pins that.
 *
 * Dates run through the same `warrantyDateSchema` as the flat fields, so HP's
 * own per-entitlement dates are preserved as reported, as ISO `YYYY-MM-DD`.
 */
const agentWarrantyEntitlementSchema = z.object({
  serviceLevelDescription: z.string().max(200).optional(),
  entitlementType: z.string().max(200).optional(),
  startDate: warrantyDateSchema,
  endDate: warrantyDateSchema,
});

export const agentWarrantyInfoSchema = z.object({
  source: z.string().min(1).max(50),
  manufacturer: z.string().min(1).max(100),
  coverageEndDate: warrantyDateSchema,
  coverageStartDate: warrantyDateSchema,
  coverageType: z.string().max(200).optional(),
  entitlements: z.array(agentWarrantyEntitlementSchema).max(MAX_AGENT_WARRANTY_ENTITLEMENTS).optional(),
  // Coverage kind derived from the macOS NDO label verb: 'subscription'
  // ("Renews ...") vs 'fixed' ("Expires ..."). Empty/absent when unknown.
  // Accept '' for back-compat: older agents (and timestamp-only/labelless/
  // localized/plist-fallback coverage) send an empty string, which a bare
  // enum rejects with invalid_enum_value → a 400 that silently drops the
  // ENTIRE warranty-info update. Treat '' as undefined/fixed downstream (#1320).
  coverageKind: z
    .enum(['subscription', 'fixed'])
    .or(z.literal(''))
    .optional(),
  deviceName: z.string().max(200).optional(),
});

export const updateHardwareSchema = z.object({
  cpuModel: z.string().optional(),
  cpuCores: z.number().int().optional(),
  cpuThreads: z.number().int().optional(),
  ramTotalMb: z.number().int().optional(),
  diskTotalGb: z.number().int().optional(),
  serialNumber: z.string().optional(),
  productSku: productSkuField,
  manufacturer: z.string().optional(),
  model: z.string().optional(),
  motherboardManufacturer: z.string().optional(),
  motherboardProduct: z.string().optional(),
  motherboardVersion: z.string().optional(),
  biosVersion: z.string().optional(),
  gpuModel: z.string().optional(),
  systemUuid: systemUuidField,
  // #8318 T1 (§12.1): false when the machine has no TPM or TBS is unavailable.
  // Tolerant like systemUuid: anything but a boolean is dropped, never a 400.
  // The EK baseline itself is never part of this report (attestation route only).
  tpmAvailable: z.unknown().optional().transform((v) => (typeof v === 'boolean' ? v : undefined)),
  // #5351: kept RAW here and validated separately with
  // agentMemoryInventorySchema by the route, so an invalid memory block is
  // logged and ignored instead of 400-ing the whole hardware report.
  memory: z.unknown().optional()
});

// Per-slot memory inventory (#5351). Wire contract:
// docs/superpowers/specs/device-lifecycle/2026-09-26-memory-modules-design.md
// Bounds mirror the device_memory_modules column widths; integers must fit
// int4. `memory` present = authoritative snapshot of every slot (populated or
// empty); absent optional fields are stored as NULL.
export const MEMORY_MODULES_MAX = 256;
const memoryInt = z.number().int().nonnegative().max(2_147_483_647).nullable().optional();
// Postgres text rejects NUL; one reaching the insert would abort the whole
// hardware transaction, so it must fail validation and drop only the block.
const noNul = (s: string) => !s.includes('\u0000');
const memoryString = (min: number, max: number) => z.string().min(min).max(max).refine(noNul, 'contains NUL');
const memoryText = (max: number) => memoryString(0, max).nullable().optional();

export const agentMemoryModuleSchema = z.object({
  slotKey: memoryString(1, 160),
  locator: memoryString(1, 128),
  bankLabel: memoryText(128),
  populated: z.boolean(),
  capacityMb: memoryInt,
  memoryType: memoryText(32),
  formFactor: memoryText(32),
  speedMts: memoryInt,
  configuredSpeedMts: memoryInt,
  manufacturer: memoryText(128),
  partNumber: memoryText(128),
  serialNumber: memoryText(128),
});

export const agentMemoryInventorySchema = z.object({
  slotsTotal: z.number().int().min(0).max(MEMORY_MODULES_MAX).nullable().optional(),
  maxCapacityMb: memoryInt,
  soldered: z.boolean().nullable().optional(),
  modules: z.array(agentMemoryModuleSchema).max(MEMORY_MODULES_MAX),
}).superRefine((value, ctx) => {
  // slotKey is the sync identity (one row per slot); a duplicate would be an
  // ambiguous snapshot, so the whole block is rejected rather than guessed at.
  const seen = new Set<string>();
  value.modules.forEach((entry, index) => {
    if (seen.has(entry.slotKey)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['modules', index, 'slotKey'], message: 'duplicate slotKey' });
    }
    seen.add(entry.slotKey);
  });
});

export type AgentMemoryInventory = z.infer<typeof agentMemoryInventorySchema>;
export type AgentMemoryModule = z.infer<typeof agentMemoryModuleSchema>;

export const updateSoftwareSchema = softwareInventoryReportSchema;

export const updateDisksSchema = z.object({
  disks: z.array(z.object({
    mountPoint: z.string().min(1),
    device: z.string().optional(),
    fsType: z.string().optional(),
    totalGb: z.number(),
    usedGb: z.number(),
    freeGb: z.number(),
    usedPercent: z.number(),
    health: z.string().optional(),
    isOsVolume: z.boolean().optional()
  })).max(100)
});

export const updateNetworkSchema = z.object({
  adapters: z.array(z.object({
    interfaceName: z.string().min(1),
    macAddress: z.string().optional(),
    ipAddress: z.string().optional(),
    ipType: z.enum(['ipv4', 'ipv6']).optional(),
    isPrimary: z.boolean().optional()
  })).max(100),
  // Active-VPN-client presence (#2139). Optional so older agents that don't
  // report VPNs still validate. Entries are validated PER-ENTRY in the handler
  // (against vpnPresenceIngestSchema), not here, so one malformed VPN can't 400
  // the whole payload and silently discard the valid adapter inventory (#3550).
  vpns: z.array(z.unknown()).max(50).optional()
});

// ============================================
// State
// ============================================

// One request carries at most DEVICE_POLICY_STATE_ROW_LIMIT entries. Strings
// have no limit here on purpose: services/devicePolicyState.ts bounds each
// entry (an over-long value is stored truncated and marked, an over-long path
// or name drops that entry only), so one long value never refuses the whole
// report. The request body limit bounds the total.
export const updateRegistryStateSchema = z.object({
  entries: z.array(z.object({
    registryPath: z.string().min(1),
    valueName: z.string().min(1),
    valueData: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    valueType: z.string().optional(),
    collectedAt: z.string().optional()
  })).max(DEVICE_POLICY_STATE_ROW_LIMIT),
  replace: z.boolean().optional().default(true)
});

export const updateConfigStateSchema = z.object({
  entries: z.array(z.object({
    filePath: z.string().min(1),
    configKey: z.string().min(1),
    configValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    collectedAt: z.string().optional()
  })).max(DEVICE_POLICY_STATE_ROW_LIMIT),
  replace: z.boolean().optional().default(true)
});

// ============================================
// Sessions
// ============================================

const sessionTypeSchema = z.enum(['console', 'rdp', 'ssh', 'other']);
const sessionActivityStateSchema = z.enum(['active', 'idle', 'locked', 'away', 'disconnected']);
const sessionEventTypeSchema = z.enum(['login', 'logout', 'lock', 'unlock', 'switch']);

// Caller verification (#6354 W01): OS identity evidence behind a session,
// read by the agent from the logon token / uid. Exactly one of sid (Windows)
// or uid (Unix) is present. `upn` is only supplied when the OS translated the
// account to a directory user principal name.
const sessionPrincipalSchema = z.object({
  sid: z.string().regex(/^S-\d(?:-\d+)+$/).max(184).optional(),
  uid: z.number().int().min(0).max(4294967295).optional(),
  username: z.string().min(1).max(255),
  upn: z.string().min(1).max(320).optional(),
}).refine((p) => (p.sid !== undefined) !== (p.uid !== undefined), 'Exactly one SID or UID is required');

export const submitSessionsSchema = z.object({
  sessions: z.array(z.object({
    username: z.string().min(1).max(255),
    sessionType: sessionTypeSchema,
    sessionId: z.string().max(128).optional(),
    loginAt: z.string().optional(),
    idleMinutes: z.number().int().min(0).max(10080).optional(),
    activityState: sessionActivityStateSchema.optional(),
    loginPerformanceSeconds: z.number().int().min(0).max(36000).optional(),
    isActive: z.boolean().optional(),
    lastActivityAt: z.string().optional(),
    principal: sessionPrincipalSchema.optional(),
  })).max(128).default([]),
  events: z.array(z.object({
    type: sessionEventTypeSchema,
    username: z.string().min(1).max(255),
    sessionType: sessionTypeSchema,
    sessionId: z.string().max(128).optional(),
    timestamp: z.string().optional(),
    activityState: sessionActivityStateSchema.optional(),
    principal: sessionPrincipalSchema.optional(),
  })).max(256).nullish(),
  collectedAt: z.string().optional(),
});

// ============================================
// Patches
// ============================================

const patchSourceSchema = z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']);

const pendingPatchSchema = z.object({
  name: z.string().min(1),
  version: z.string().optional(),
  currentVersion: z.string().optional(),
  packageId: z.string().max(256).optional(),
  vendor: z.string().max(255).optional(),
  kbNumber: z.string().optional(),
  externalId: z.string().optional(),
  category: z.string().optional(),
  severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
  // Provenance of `severity` (#9387): 'vendor' or 'derived'. Deliberately a
  // free string, narrowed at ingest: an unrecognised value from a newer agent
  // is dropped (stored as NULL) rather than rejecting the whole scan — and so
  // is a malformed one (`.catch`), since a bad provenance label must never
  // cost the device its whole patch inventory.
  severitySource: z.string().max(32).optional().catch(undefined),
  // What this device says the update is (#11073). A free string narrowed at
  // ingest for the same reason as `severitySource`: an unrecognised or malformed
  // value is dropped rather than costing the device its whole patch inventory.
  reportedUpdateType: z.string().max(32).optional().catch(undefined),
  reportedUpdateOwner: z.string().max(32).optional().catch(undefined),
  size: z.number().int().optional(),
  requiresRestart: z.boolean().optional(),
  releaseDate: z.string().optional(),
  description: z.string().optional(),
  // Windows install scope the agent discovered this package at (#2727).
  // Absent for providers with no scope concept — treated as machine-wide.
  scope: z.enum(['machine', 'user']).optional(),
  source: patchSourceSchema.default('custom')
});

const installedPatchSchema = z.object({
  name: z.string().min(1),
  version: z.string().optional(),
  packageId: z.string().max(256).optional(),
  vendor: z.string().max(255).optional(),
  kbNumber: z.string().optional(),
  externalId: z.string().optional(),
  category: z.string().optional(),
  source: patchSourceSchema.default('custom'),
  installedAt: z.string().optional()
});

export const submitPendingPatchesSchema = z.object({
  patches: z.array(pendingPatchSchema).max(5000),
  source: patchSourceSchema.optional(),
  full: z.boolean().optional().default(false),
  // Source buckets the full scan actually covered (#2217). When present on a
  // full upload, only pending rows from these sources are swept to 'missing';
  // sources whose providers were skipped (e.g. winget without a helper
  // session) or failed keep their rows. Absent → legacy full sweep. Only read
  // when full is true; ignored (harmlessly) on targeted/non-full uploads.
  //
  // Forward/backward compat: this object MUST stay non-strict. An old API
  // silently drops this unknown field and falls back to sweep-all (safe
  // degrade). If this schema is ever hardened to .strict(), a new agent's
  // coveredSources payload would 400 and patch uploads would stop entirely —
  // do not do that without a coordinated agent-fleet rollout.
  coveredSources: z.array(patchSourceSchema).max(10).optional(),
  // Whether the agent's user-context winget pass actually ran this scan
  // (#2727). It is a SECOND coverage axis, orthogonal to coveredSources: the
  // SYSTEM machine-scope pass can succeed (third_party covered) while per-user
  // apps went unlooked-at because nobody was logged in. Only when this is
  // explicitly true are user-scope pending rows eligible to be swept to
  // 'missing' — otherwise the sweep would tombstone rows the scan never saw,
  // the #2217 failure mode one axis down. Absent (legacy agents, non-Windows,
  // devices with no winget provider) is treated as "not scanned".
  userScopeScanned: z.boolean().optional()
});

export const submitInstalledPatchesSchema = z.object({
  installed: z.array(installedPatchSchema).max(5000),
  // A complete installed report (#14480): `full: true` together with
  // `coveredSources` says this list is everything the device currently has
  // installed from those sources, so installed rows of those sources that it
  // no longer lists are marked 'missing'. Unlike the pending route there is no
  // legacy sweep-all: without both fields (every agent before #14480, a failed
  // or partial installed scan) nothing is swept. Non-strict for the same
  // compatibility reason as submitPendingPatchesSchema.
  full: z.boolean().optional(),
  coveredSources: z.array(patchSourceSchema).max(10).optional()
});

export const submitPatchesSchema = z.object({
  patches: z.array(pendingPatchSchema).max(5000),
  installed: z.array(installedPatchSchema).max(5000).optional()
});

// ============================================
// Connections
// ============================================

export const submitConnectionsSchema = z.object({
  connections: z.array(z.object({
    protocol: z.enum(['tcp', 'tcp6', 'udp', 'udp6']),
    localAddr: z.string().min(1),
    localPort: z.number().int().min(0).max(65535),
    remoteAddr: z.string().optional(),
    remotePort: z.number().int().min(0).max(65535).optional(),
    state: z.string().optional(),
    pid: z.number().int().optional(),
    processName: z.string().optional()
  })).max(10000)
});

// ============================================
// Agent Diagnostic Logs
// ============================================

export const agentLogEntrySchema = z.object({
  timestamp: z.string().datetime(),
  level: z.enum(['debug', 'info', 'warn', 'error']),
  component: z.string().max(100),
  message: z.string(),
  fields: z.record(z.string(), z.any()).optional().refine(
    (val) => !val || JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  ),
  agentVersion: z.string().max(50).optional(),
});

export const agentLogIngestSchema = z.object({
  logs: z.array(agentLogEntrySchema).max(500),
});

// ============================================
// Event Logs
// ============================================

export const EVENT_LOG_EMPTY_MESSAGE_PLACEHOLDER = '(no message text)';

// device_event_logs.source column width (varchar(255)).
const EVENT_LOG_SOURCE_MAX = 255;

function truncateToCodePoints(max: number) {
  return (value: string): string => {
    // Cheap path: UTF-16 length <= max implies code points <= max.
    if (value.length <= max) return value;
    const points = Array.from(value);
    return points.length <= max ? value : points.slice(0, max).join('');
  };
}

export const eventLogRowSchema = z.object({
  timestamp: z.string().min(1),
  level: z.enum(['info', 'warning', 'error', 'critical']),
  category: z.enum(['security', 'hardware', 'application', 'system']),
  // device_event_logs.source is varchar(255). An over-long source passed
  // validation and then failed the whole 100-row insert batch (Postgres
  // 22001), losing ~99 neighbouring events. It is a display/grouping label, so
  // truncate to the column width rather than drop the row. Cut by code point
  // (Postgres counts characters) so a surrogate pair is never split.
  source: z.string().min(1).transform(truncateToCodePoints(EVENT_LOG_SOURCE_MAX)),
  // device_event_logs.event_id is varchar(100). Without this bound an
  // over-long id passed validation and then failed the whole 100-row insert
  // batch; now only that row is dropped (counted in invalidDropped). The
  // agent bounds its own ids to 100 characters (#10731,
  // agent/internal/collectors/eventlogs_ids.go).
  eventId: z.string().max(100).optional(),
  // The agent truncates every event message to 500 chars on all collector
  // paths (eventlogs_{windows,darwin,linux}.go), but that cap is agent-side
  // only — a compromised or older agent could POST arbitrarily large messages
  // into device_event_logs, which carries a GIN trigram index (search) that
  // bloats super-linearly in value size. Re-bound it server-side. 2000 (4x the
  // agent truncation) leaves headroom for the one un-truncated darwin path
  // (crash-report synthesized messages, eventlogs_darwin.go) and future
  // collectors while still hard-bounding the abuse vector. (#2642)
  message: z.preprocess(
    (value) => typeof value === 'string' && value.trim() === ''
      ? EVENT_LOG_EMPTY_MESSAGE_PLACEHOLDER
      : value,
    z.string().min(1).max(2000),
  ),
  details: z.record(z.string(), z.unknown()).optional().refine(
    (val) => !val || JSON.stringify(val).length <= 65536,
    { message: 'Object too large (max 64KB)' }
  )
});

export const submitEventLogsSchema = z.object({
  events: z.array(z.unknown()).max(5000),
});

// ============================================
// Change Tracking
// ============================================

export const changeTypeValues = [
  'software',
  'service',
  'startup',
  'network',
  'scheduled_task',
  'user_account',
  'hardware',
  'os_version'
] as const;

export const changeActionValues = [
  'added',
  'removed',
  'modified',
  'updated'
] as const;

/**
 * Per-request cap on `submitChangesSchema.changes[]`. Resolved + clamped
 * once at module-load so a misconfigured env var (NaN, 0, negative,
 * unbounded) can never propagate into `z.array().max(...)` and either
 * (a) reject every legitimate ingest, fleet-wide, with a generic 400,
 * or (b) make the array length effectively unbounded.
 *
 * Default 50000 was chosen to fit large Linux package-inventory deltas
 * under the existing 5 MB body / 10 MB decompressed guards in
 * `changes.ts:66-77`. The hard ceiling of 200000 is the safety stop
 * even if an operator sets the env var to something unreasonable —
 * matches the rationale in #752 review (Todd, 2026-05-19).
 */
const CHANGE_INGEST_MAX_ITEMS_DEFAULT = 50000;
const CHANGE_INGEST_MAX_ITEMS_CEILING = 200000;
function resolveChangeIngestMaxItems(): number {
  const raw = process.env.CHANGE_INGEST_MAX_ITEMS;
  if (!raw) return CHANGE_INGEST_MAX_ITEMS_DEFAULT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > CHANGE_INGEST_MAX_ITEMS_CEILING) {
    return CHANGE_INGEST_MAX_ITEMS_DEFAULT;
  }
  return parsed;
}
export const CHANGE_INGEST_MAX_ITEMS = resolveChangeIngestMaxItems();
// Re-exported for tests of the resolver. Production code reads
// CHANGE_INGEST_MAX_ITEMS (the resolved value) directly.
export const __resolveChangeIngestMaxItemsForTests = resolveChangeIngestMaxItems;

export const submitChangesSchema = z.object({
  changes: z.array(z.object({
    timestamp: z.string().datetime({ offset: true }),
    changeType: z.enum(changeTypeValues),
    changeAction: z.enum(changeActionValues),
    subject: z.string().min(1).max(500),
    beforeValue: z.record(z.string(), z.any()).optional().refine(
      (value) => !value || JSON.stringify(value).length <= 65535,
      { message: 'beforeValue too large (max 64KB)' }
    ),
    afterValue: z.record(z.string(), z.any()).optional().refine(
      (value) => !value || JSON.stringify(value).length <= 65535,
      { message: 'afterValue too large (max 64KB)' }
    ),
    details: z.record(z.string(), z.any()).optional().refine(
      (value) => !value || JSON.stringify(value).length <= 65535,
      { message: 'details too large (max 64KB)' }
    ),
  })).max(CHANGE_INGEST_MAX_ITEMS).default([])
});

// ============================================
// Download
// ============================================

export const VALID_OS = new Set(['linux', 'darwin', 'windows']);
export const VALID_ARCH = new Set(['amd64', 'arm64']);

// ============================================
// Policy Probe Types
// ============================================

export type PolicyRegistryProbeUpdate = {
  registry_path: string;
  value_name: string;
};

export type PolicyConfigProbeUpdate = {
  file_path: string;
  config_key: string;
};

export type PolicyProbeConfigUpdate = {
  policy_registry_state_probes: PolicyRegistryProbeUpdate[];
  policy_config_state_probes: PolicyConfigProbeUpdate[];
};

// ============================================
// Filesystem Threshold Constants
// ============================================

export function parseEnvBoundedNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.round(parsed);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

export const filesystemDiskThresholdPercent = parseEnvBoundedNumber(
  process.env.FILESYSTEM_ANALYSIS_DISK_THRESHOLD,
  85,
  50,
  100
);
// One day: an automatic scan reads the whole volume, which takes hours of CPU on
// a disk with many files, and the disk stays over the threshold afterwards (#15467).
export const filesystemThresholdCooldownMinutes = parseEnvBoundedNumber(
  process.env.FILESYSTEM_ANALYSIS_THRESHOLD_COOLDOWN_MINUTES,
  1440,
  5,
  1440
);
export const filesystemAutoResumeMaxRuns = parseEnvBoundedNumber(
  process.env.FILESYSTEM_ANALYSIS_AUTO_RESUME_MAX_RUNS,
  200,
  1,
  5000
);
