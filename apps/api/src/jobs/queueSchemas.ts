import { z } from 'zod';
import { verifiedNetworkSchema } from '@breeze/shared';
import { seedResultShape, seedSnapshotShape } from '../services/backupSeedResultSchema';
import { EVENT_SUBSCRIBER_IDS } from '../services/eventSubscriberIds';

export const desktopSessionFinalizationJobDataSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().uuid(),
  finalizationId: z.string().uuid(),
}).strict();

export const queueActorMetaSchema = z.object({
  actorType: z.enum(['system', 'agent', 'user', 'service']),
  actorId: z.string().min(1).nullable().optional(),
  source: z.string().min(1),
}).strict();

export const backupSnapshotFileSchema = z
  .object({
    sourcePath: z.string().min(1),
    // Stable pre-VSS path (D12): under a shadow copy sourcePath is the
    // \\?\GLOBALROOT device path; originalPath is the real C:\ path the index,
    // browse tree and selective restore must use. Strict schema: a missing entry
    // here silently drops the whole result and leaves the job running forever.
    originalPath: z.string().min(1).optional(),
    // W02: content-less entries (symlinks/directories) never upload an
    // object, so backupPath is '' for those — see the superRefine below.
    backupPath: z.string(),
    size: z.number().nonnegative().optional(),
    modTime: z.string().min(1).optional(),
    // W02 fidelity — mirrors resultSchemas.ts's backupSnapshotFileResultSchema.
    kind: z.enum(['symlink', 'dir']).optional(),
    linkTarget: z.string().optional(),
  })
  .strict()
  .superRefine((file, ctx) => {
    if (!file.kind && file.backupPath.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['backupPath'], message: 'backupPath is required for file entries' });
    }
  });

export const backupSnapshotSummarySchema = z.object({
  ...seedSnapshotShape,
  id: z.string().min(1),
  timestamp: z.string().min(1).optional(),
  size: z.number().nonnegative().optional(),
  files: z.array(backupSnapshotFileSchema).optional(),
  // D18 (#5429/§3.1): mirrors resultSchemas.ts's backupSnapshotResultSchema —
  // must be added here too or `.strict()` drops/rejects these before
  // backupWorker.ts's process-results handler ever sees them.
  baseSnapshotId: z.string().optional(),
  formatVersion: z.number().optional(),
  backupIdentity: z.string().optional(),
}).strict();

export const backupProcessResultSchema = z.object({
  ...seedResultShape,
  status: z.string().min(1),
  // The AGENT's own terminal status, as opposed to `status` above which is the
  // outer command-result status (completed/failed, derived from a success
  // bool). Kept as a separate key precisely because the two collide by name:
  // `partial` can only ever arrive on this one (#3000).
  agentStatus: z.string().min(1).optional(),
  jobId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  filesBackedUp: z.number().int().nonnegative().optional(),
  bytesBackedUp: z.number().nonnegative().optional(),
  uploadedBytes: z.number().int().nonnegative().optional(),
  warning: z.string().min(1).optional(),
  errorCount: z.number().int().nonnegative().optional(),
  referencedFiles: z.number().int().nonnegative().optional(),
  referencedBytes: z.number().nonnegative().optional(),
  // system_image (system-state) backups carry the OS-artifact manifest and a
  // derived backup type; forwarded through the queue so persistence can label
  // the snapshot and BMR restore can read the manifest. Manifest typed as an
  // open z.record (arbitrary keys allowed) so an unmodeled field never fails
  // the job. NOTE: this schema itself is .strict(), so new *top-level* fields
  // still must be declared here or the whole job fails validation.
  // Free-form job metadata the agent attaches (#5413). Persistence reads it
  // (normalizeMetadata in backupResultPersistence.ts) and the Redis-DOWN inline
  // branch already carried it by spread — declaring it here is what lets the
  // queued path carry it too. Open record for the same reason as the manifests.
  metadata: z.record(z.string(), z.unknown()).optional(),
  backupType: z.enum(['file', 'system_image', 'database', 'application']).optional(),
  systemStateManifest: z.record(z.string(), z.unknown()).nullish(),
  // Bare-metal recovery (W01): disk layout + guard verdict, forwarded the same
  // way systemStateManifest is — open record for the manifest, closed shape
  // for the verdict. See routes/backup/resultSchemas.ts's twins for the
  // rationale.
  layoutManifest: z.record(z.string(), z.unknown()).nullish(),
  bareMetal: z.object({ restorable: z.boolean(), reasons: z.array(z.string()) }).nullish(),
  // Windows VSS diagnostics (#3027), forwarded so persistence can write
  // backup_jobs.vss_metadata. `z.unknown()` rather than a record for the same
  // reason as the ingress schema (routes/backup/resultSchemas.ts): this parse
  // runs inside enqueueBackupResults and THROWS BEFORE queue.add, so a shape
  // assertion here would discard the entire terminal result — snapshot id,
  // counters and all — over a diagnostics blob. Validation and bounding happen
  // in sanitizeVssMetadata at the write. Note the .strict() rule still applies:
  // the TOP-LEVEL key has to be declared right here or the job dead-letters.
  vssMetadata: z.unknown().optional(),
  snapshot: backupSnapshotSummarySchema.optional(),
  // Snapshot attestation envelope, forwarded verbatim; validated where it is
  // recorded (services/backupAttestation.ts). Same `z.unknown()` reasoning as
  // vssMetadata above.
  attestation: z.unknown().optional(),
  error: z.string().min(1).optional(),
}).strict();

// #12061: expired-snapshot cleanup runs on its own queue
// (backupSnapshotCleanupWorker.ts). The same job shape stays in
// backupQueueJobDataSchema so a job a previous version queued on the shared
// backup queue still parses there and completes as a no-op.
export const backupSnapshotCleanupQueueJobDataSchema = z.object({
  type: z.literal('cleanup-expired-snapshots'),
  meta: queueActorMetaSchema.optional(),
}).strict();
export type BackupSnapshotCleanupQueueJobData = z.infer<typeof backupSnapshotCleanupQueueJobDataSchema>;

export const backupQueueJobDataSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('check-schedules'),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('expire-recovery-tokens'),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('cleanup-expired-snapshots'),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('dispatch-backup'),
    jobId: z.string().min(1),
    configId: z.string().min(1),
    orgId: z.string().min(1),
    deviceId: z.string().min(1),
    // Site-ceiling gate contract §3: backup_configs.approval_generation
    // snapshotted at enqueue time; undefined for jobs enqueued before this
    // field existed (legacy job payloads never re-hydrate this field, so the
    // dispatch precheck treats undefined as "skip the comparison").
    configGeneration: z.number().int().optional(),
    // Set only on a dispatch queued again because the device had not reported
    // its backup helper yet (backupWorker holdForHelperReport): the number of
    // that re-queue and when the wait began (ISO 8601), which bounds it.
    capabilityWaitAttempt: z.number().int().positive().optional(),
    capabilityWaitSince: z.string().datetime().optional(),
    // #11013, set by the scheduler alone (never on a manual job, nor when the
    // policy turned runMissedBackupsOnConnect off): how long this job may wait
    // for an offline device. Absent means an offline device fails the job.
    catchUpUntil: z.string().datetime().optional(),
    // #11013: this dispatch was queued because the agent connected, for a job
    // that is already waiting (backupEnqueue.enqueueBackupCatchUpDispatch).
    catchUpDispatch: z.literal(true).optional(),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('process-results'),
    jobId: z.string().min(1),
    orgId: z.string().min(1),
    deviceId: z.string().min(1),
    result: backupProcessResultSchema,
    // Set by the result handler only after it consumed this job's dispatch
    // expectation. A queue item without it (enqueued by an older API) never
    // records a snapshot attestation.
    dispatchExpectationVerified: z.literal(true).optional(),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
]);

// #15481: the web server a scan found behind a port. Every part is an enum or
// length-capped, so the value adds a small fixed size to a stored port.
const webCheckedAtSchema = z.string().max(40).datetime({ offset: true });
const discoveredPortWebSchema = z.discriminatedUnion('scheme', [
  z.object({ scheme: z.literal('http'), checkedAt: webCheckedAtSchema }).strict(),
  z.object({
    scheme: z.literal('https'),
    tls: z.enum(['trusted', 'untrusted']).optional(),
    checkedAt: webCheckedAtSchema,
  }).strict(),
]);

/** A port's `service` is a short name; anything longer is cut to this many characters, never refused. */
const MAX_SERVICE_CHARS = 64;

const discoveredOpenPortSchema = z.object({
  port: z.number().int().nonnegative(),
  // Cut by whole characters (at most two UTF-16 units each): jsonb refuses half of a surrogate pair.
  service: z.string().transform((s) => Array.from(s.slice(0, MAX_SERVICE_CHARS * 2)).slice(0, MAX_SERVICE_CHARS).join('')),
  // Absent: not checked for a web server. null: checked, none answered. An
  // unusable value becomes absent instead of failing the whole scan's result.
  web: discoveredPortWebSchema.nullable().optional().catch(undefined),
}).strict();
export type DiscoveredOpenPort = z.infer<typeof discoveredOpenPortSchema>;

/**
 * One entry per valid port number, so a host lists at most 65535. Of two entries
 * for a port, one with a web server wins, then one that was checked, then the first.
 */
export function normalizeOpenPorts(ports: readonly DiscoveredOpenPort[]): DiscoveredOpenPort[] {
  const rank = ({ web }: DiscoveredOpenPort) => (web ? 2 : web === null ? 1 : 0);
  const byPort = new Map<number, DiscoveredOpenPort>();
  for (const entry of ports) {
    if (entry.port < 1 || entry.port > 65535) continue;
    const kept = byPort.get(entry.port);
    if (!kept || rank(entry) > rank(kept)) byPort.set(entry.port, entry);
  }
  return [...byPort.values()];
}

/** How many `web` values of a scan result the schema above drops as unusable, so the caller can log it once. */
export function countUnusableWebChecks(hosts: ReadonlyArray<{ openPorts?: ReadonlyArray<{ web?: unknown }> | null }>): number {
  return hosts.flatMap((host) => host.openPorts ?? [])
    .filter(({ web }) => web != null && !discoveredPortWebSchema.safeParse(web).success).length;
}

export const discoveredHostResultSchema = z.object({
  ip: z.string().min(1),
  mac: z.string().min(1).optional(),
  hostname: z.string().min(1).optional(),
  netbiosName: z.string().min(1).optional(),
  assetType: z.string().min(1),
  manufacturer: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  // []: every port tried, none open. null: none found open, but not every port was tried, or none was scanned.
  // Absent: an agent without the web check, which found none open or scanned none.
  openPorts: z.array(discoveredOpenPortSchema).transform(normalizeOpenPorts).nullable().optional(),
  // #15481: not every port was tried, so a port missing from openPorts is not known to be closed.
  openPortsPartial: z.literal(true).optional(),
  osFingerprint: z.string().min(1).optional(),
  snmpData: z.object({
    sysDescr: z.string().optional(),
    sysObjectId: z.string().optional(),
    sysName: z.string().optional(),
  }).strict().optional(),
  responseTimeMs: z.number().nonnegative().optional(),
  methods: z.array(z.string().min(1)),
  firstSeen: z.string().datetime({ offset: true }).optional(),
  lastSeen: z.string().datetime({ offset: true }).optional(),
}).strict();

const lldpNeighborSchema = z.object({
  localPort: z.string(),
  localIfName: z.string().optional(),
  remoteChassisId: z.string(),
  remotePortId: z.string(),
  remoteSysName: z.string().optional(),
}).strict();
const cdpNeighborSchema = z.object({
  localPort: z.string(),
  remoteDeviceId: z.string(),
  remotePortId: z.string(),
  remoteAddress: z.string().optional(),
}).strict();
export const fdbEntrySchema = z.object({
  mac: z.string().min(1),
  bridgePort: z.number().int().nonnegative(),
  ifName: z.string().min(1).optional(),
  vlan: z.number().int().positive().optional(),
}).strict();
export const deviceAdjacencySchema = z.object({
  sourceDeviceIp: z.string(),
  sourceChassisId: z.string().optional(),
  lldp: z.array(lldpNeighborSchema),
  cdp: z.array(cdpNeighborSchema),
  fdb: z.array(fdbEntrySchema).default([]),
}).strict();

export const discoveryQueueJobDataSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('schedule-profiles'),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('dispatch-scan'),
    jobId: z.string().min(1),
    profileId: z.string().min(1),
    orgId: z.string().min(1),
    siteId: z.string().min(1),
    agentId: z.string().min(1).nullable().optional(),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('process-results'),
    jobId: z.string().min(1),
    profileId: z.string().min(1).optional(),
    orgId: z.string().min(1),
    siteId: z.string().min(1),
    hosts: z.array(discoveredHostResultSchema),
    hostsScanned: z.number().int().nonnegative(),
    hostsDiscovered: z.number().int().nonnegative(),
    adjacency: z.array(deviceAdjacencySchema).optional(),
    // Learned networks (#12369): the fingerprint a guarded result proved, re-verified in the storing transaction.
    verifiedNetwork: verifiedNetworkSchema.optional(),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
]);

export const monitorCheckResultSchema = z.object({
  monitorId: z.string().min(1),
  checkId: z.string().min(1).optional(),
  status: z.enum(['online', 'offline', 'degraded']),
  responseMs: z.number().nonnegative(),
  statusCode: z.number().int().nonnegative().optional(),
  error: z.string().min(1).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
}).strict();

export const monitorQueueJobDataSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('check-monitor'),
    monitorId: z.string().min(1),
    orgId: z.string().min(1),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('process-check-result'),
    monitorId: z.string().min(1),
    result: monitorCheckResultSchema,
    // #5291 W04 - the org the probe ran FOR and the device it ran FROM. Both
    // optional so a payload enqueued before this wave still parses at the
    // dequeue boundary instead of dead-lettering the drain.
    orgId: z.string().min(1).optional(),
    deviceId: z.string().min(1).optional(),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('monitor-scheduler'),
    meta: queueActorMetaSchema.optional(),
  }).strict(),
]);

// Closed set of assignment levels resolveDeviceIdsForAssignment() understands.
// An unknown level used to be silently warned-and-skipped at runtime; constrain
// it here so a malformed level is dead-lettered at the dequeue boundary instead.
export const automationAssignmentLevelSchema = z.enum([
  'device',
  'device_group',
  'site',
  'organization',
  'partner',
]);

const automationAssignmentTargetSchema = z.object({
  level: automationAssignmentLevelSchema,
  targetId: z.string().min(1),
}).strict();

/**
 * AI agents wave 3d (#3824): what event bound this run, carried from
 * processTriggerEvent to the runtime. `.optional()` on purpose — jobs enqueued
 * before this deploy carry no triggerContext and MUST still parse.
 * Parity with services/automationRuntime.ts `AutomationTriggerContext` is
 * enforced by the compiler at automationWorker's two call sites (enqueue writes
 * the runtime type into this shape; processExecuteRun reads this shape back into
 * the runtime type), so no duplicated type assertion is needed here.
 */
export const automationTriggerContextSchema = z.object({
  alertId: z.string().nullable(),
  eventId: z.string().nullable(),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).nullable(),
  ruleId: z.string().nullable(),
}).strict();

export const automationQueueJobDataSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('scan-schedules'),
    scanAt: z.string().min(1),
  }).strict(),
  z.object({
    type: z.literal('trigger-schedule'),
    automationId: z.string().min(1),
    slotKey: z.string().min(1),
    scanAt: z.string().min(1),
    // #5221 B2 (Decision 6): `false` only when the scan read the row as
    // SWITCHED. Absent ⇒ true: the scan read it unswitched, or the job predates
    // the field (no row could be switched before this field existed). Legacy
    // attempts such a job; the occurrence claim dedupes it against the flow.
    enqueuedWhileUnswitched: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal('trigger-event'),
    automationId: z.string().min(1),
    eventType: z.string().min(1),
    eventId: z.string().min(1).optional(),
    // Preserve the event tenant for partner-wide automation skip diagnostics.
    eventOrgId: z.string().min(1).optional(),
    eventPayload: z.record(z.string(), z.unknown()).optional(),
    eventTimestamp: z.string().min(1),
    // #5221 B2 — as trigger-schedule's: false only from the switched-row fan-out.
    enqueuedWhileUnswitched: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal('execute-run'),
    runId: z.string().min(1),
    targetDeviceIds: z.array(z.string().min(1)).optional(),
    triggerContext: automationTriggerContextSchema.optional(),
  }).strict(),
  z.object({
    type: z.literal('trigger-config-policy-schedule'),
    configPolicyAutomationId: z.string().min(1),
    configPolicyAutomationName: z.string().min(1),
    assignmentTargets: z.array(automationAssignmentTargetSchema).optional(),
    // Backward compatibility with already-enqueued (pre-deploy) jobs that carry
    // a single legacy assignment target rather than the assignmentTargets[] array.
    assignmentLevel: automationAssignmentLevelSchema.optional(),
    assignmentTargetId: z.string().min(1).optional(),
    policyId: z.string().min(1),
    policyName: z.string().min(1),
    // The ASSIGNED policy this dispatch runs for (#5080). Through the effective
    // view one feature-link id belongs to the authoring parent AND every child,
    // so the run-time ownership clamp cannot reverse-map the link — it clamps on
    // this id. Optional purely so jobs enqueued before the deploy still parse;
    // handlers fall back to `policyId`, which has always carried the same value.
    configPolicyId: z.string().min(1).optional(),
    // #13838 (C10): the schedule trigger of the item this slot is for. Absent
    // on a job queued before #13838, which ran the item's legacy columns; the
    // handler runs such a job under its legacy occurrence key.
    triggerKey: z.string().uuid().optional(),
    slotKey: z.string().min(1),
    scanAt: z.string().min(1),
  }).strict(),
  z.object({
    type: z.literal('execute-config-policy-run'),
    configPolicyAutomationId: z.string().min(1),
    // Same rule one queue stage later. Optional for pre-deploy jobs only; a run
    // that arrives without it is SKIPPED rather than executed under a guessed
    // owner (the next scheduler tick re-enqueues it with the id).
    configPolicyId: z.string().min(1).optional(),
    // The automation_runs row the trigger stage wrote (devices, trigger label
    // and occurrence recorded on it). The worker acts only on that row.
    // Optional so jobs queued before the field existed still parse.
    runId: z.string().uuid().optional(),
    // Jobs queued by the previous version carry these instead of a runId.
    // For one release the worker records such a job as a run row first
    // (occurrence of this automation only, devices that resolve to the policy
    // now), then acts only on that row; a job that names a runId never has
    // them read.
    targetDeviceIds: z.array(z.string().min(1)).optional(),
    triggeredBy: z.string().min(1).optional(),
    occurrenceKey: z.string().min(1).max(255).optional(),
  }).strict(),
]);

/**
 * AI agents wave 3c: the `ai-agent` queue's only payload.
 *
 * Deliberately carries the run id and NOTHING else — org, device, mode and the
 * policy snapshot all live on the `ai_agent_runs` row the admission gate
 * (`services/aiAgents/runService.ts`) already committed. A job that carried its
 * own copy of the authority could be replayed against a run whose policy has
 * since changed; re-reading the row makes the DB the single source of truth for
 * what the run is allowed to do.
 */
export const aiAgentQueueJobDataSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('execute-agent-run'),
    runId: z.string().min(1),
  }).strict(),
]);

/**
 * The `agent-notify-retry` queue's only payload (AI agents wave 4a, Task 6,
 * #3826). Carries the run id and nothing else — same reasoning as the
 * `ai-agent` queue above: `deliverRunFinishedNotifications` re-reads the run,
 * agent, and policy snapshot fresh from the DB, so a stale copy in the job
 * payload can never drift from what actually got committed.
 */
export const agentNotifyRetryQueueJobDataSchema = z.object({
  runId: z.string().min(1),
}).strict();

/**
 * The `fix-watch` queue's payload (AI agents wave 6 PR 2, Task 3, #3828).
 * `phase` discriminates the delayed checks a watch goes through — the job
 * body re-reads the watch (and the alert it references) fresh from the DB by
 * id, so the payload carries nothing beyond identity, same reasoning as
 * `agentNotifyRetryQueueJobDataSchema` above.
 *
 * P2-5 (#4192) adds a THIRD variant, `recover`: the fleet-wide sweep that
 * re-enqueues watches whose phase-1 job was lost between the row's commit and
 * its `queue.add` (the enqueue is deliberately post-commit — `bullmqQueue.ts`
 * forbids enqueueing inside a held DB context, #1105). It carries no
 * `watchId` at all, which is why this became a DISCRIMINATED UNION rather
 * than an optional field: a `recover` job with a watch id, or a phase job
 * without one, is a producer bug and must be rejected as malformed rather
 * than silently sweeping/checking the wrong thing. It rides the EXISTING
 * `fix-watch` queue and `check-fix-watch` job name, so no new queue, no new
 * `workerRegistry` entry, and — at a 2-minute interval, far below
 * `COARSE_REPEAT_INTERVAL_MS` — no `scheduleRegistry` slot.
 */
export const fixWatchQueueJobDataSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('phase1'), watchId: z.string().min(1) }).strict(),
  z.object({ phase: z.literal('phase2'), watchId: z.string().min(1) }).strict(),
  z.object({ phase: z.literal('recover') }).strict(),
]);

export const sensitiveDataQueueJobDataSchema = z.union([
  z.object({
    type: z.literal('dispatch-scan'),
    scanId: z.string().min(1),
    origin: z.literal('manual'),
  }).strict(),
  z.object({
    type: z.literal('dispatch-scan'),
    scanId: z.string().min(1),
    origin: z.literal('policy_scheduler'),
    authorityGeneration: z.string().uuid(),
  }).strict(),
  z.object({
    type: z.literal('schedule-policies'),
    scanAt: z.string().min(1),
  }).strict(),
]);

/**
 * #6263 W01. `origin` distinguishes a tech pressing "Scan now" from the 60 s
 * policy tick; only the scheduler variant carries the occurrence it was created
 * for, which is what makes a duplicate tick a no-op.
 */
export const securityScanQueueJobDataSchema = z.union([
  z.object({
    type: z.literal('dispatch-scan'),
    scanId: z.string().uuid(),
    origin: z.literal('manual'),
  }).strict(),
  z.object({
    type: z.literal('dispatch-scan'),
    scanId: z.string().uuid(),
    origin: z.literal('policy_scheduler'),
    configPolicyId: z.string().uuid(),
    occurrenceIso: z.string().min(1),
  }).strict(),
  // #6263 W05 — a sweep scan admitted by the pump. The claim re-reads the
  // sweep row (state, expiry, org) under the partner lock before dispatching.
  z.object({
    type: z.literal('dispatch-scan'),
    scanId: z.string().uuid(),
    origin: z.literal('sweep'),
    sweepId: z.string().uuid(),
  }).strict(),
  z.object({
    type: z.literal('schedule-policies'),
    scanAt: z.string().min(1),
  }).strict(),
  // #6263 W05 — the single-flight sweep pump (repeatable + one coalescing
  // immediate job after a create).
  z.object({
    type: z.literal('pump-sweeps'),
    tickAt: z.string().min(1),
  }).strict(),
]);

export type SecurityScanQueueJobData = z.infer<typeof securityScanQueueJobDataSchema>;

export const drExecutionQueueJobDataSchema = z.object({
  type: z.literal('reconcile-execution'),
  executionId: z.string().min(1),
  meta: queueActorMetaSchema.optional(),
}).strict();

export const recoveryMediaQueueJobDataSchema = z.object({
  type: z.literal('build-media'),
  artifactId: z.string().min(1),
  meta: queueActorMetaSchema.optional(),
}).strict();

export const vulnSourceSyncSchema = z.object({
  source: z.enum(['msrc', 'nvd', 'sofa', 'kev_epss']),
  month: z.string().optional(),
}).strict();

/** `nvd-reimport` tick on the vuln-source-sync queue (#14475): no payload. */
export const nvdReimportJobSchema = z.object({}).strict();

/**
 * Wave 3.5c dispatch queue (#4085): the envelope for a `BreezeEvent` as it
 * rides a job payload. Mirrors `BreezeEvent`'s own field set exactly (see
 * services/eventBus.ts) rather than the full EventType union — `type` stays
 * `z.string()` so adding a new event type never requires a matching edit
 * here. `payload` and `metadata.correlationId/causationId/userId` stay open
 * (the publisher already owns their shape); only the envelope itself is
 * `.strict()` so a genuinely new top-level BreezeEvent field is caught here.
 */
const breezeEventMetadataJobSchema = z.object({
  correlationId: z.string().optional(),
  causationId: z.string().optional(),
  userId: z.string().optional(),
  timestamp: z.string().min(1),
  // Tool catalog W04 (#5219), Decision 14: flow ancestry stamped by
  // publishEvent from the flowExecutionContext frame. Without these two keys
  // this .strict() schema would drop every event a flow step causes at dequeue
  // in 'enforce' mode (eventDispatchWorker).
  flowRunId: z.string().uuid().optional(),
  flowChainDepth: z.number().int().min(0).max(3).optional(),
}).strict();

const breezeEventEnvelopeSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  orgId: z.string().min(1),
  audienceUserId: z.string().min(1).optional(),
  siteId: z.string().min(1).optional(),
  source: z.string().min(1),
  priority: z.enum(['low', 'normal', 'high', 'critical']),
  payload: z.record(z.string(), z.unknown()),
  metadata: breezeEventMetadataJobSchema,
}).strict();

const eventSubscriberIdSchema = z.enum(EVENT_SUBSCRIBER_IDS);

/**
 * `event-dispatch` queue, `route-event` job (services/eventDispatchQueue.ts).
 * Snapshots the PUBLISHER's routing plan verbatim — the router (task 6) trusts
 * `matchedSubscriberIds`/`queueSubscriberIds` as-is and never recomputes them.
 */
export const routeEventJobDataSchema = z.object({
  v: z.literal(1),
  mode: z.enum(['shadow', 'enforce']),
  event: breezeEventEnvelopeSchema,
  matchedSubscriberIds: z.array(eventSubscriberIdSchema),
  queueSubscriberIds: z.array(eventSubscriberIdSchema),
}).strict();

/**
 * `event-dispatch` queue, `deliver-event` job — one durable delivery to ONE
 * subscriber (produced by the router from a route-event job's
 * `queueSubscriberIds`; consumed by the per-subscriber delivery worker).
 */
export const deliverEventJobDataSchema = z.object({
  v: z.literal(1),
  subscriberId: eventSubscriberIdSchema,
  event: breezeEventEnvelopeSchema,
}).strict();

/**
 * #5205 W05 (#5210), spec §6.3 — the AI Operator task coordinator's wake
 * queue. `jobs/aiOperatorTaskOutboxPublisher.ts` (this wave) is the sole
 * producer, draining `ai_operator_task_outbox`; the task coordinator (W06,
 * not built yet) is the sole consumer. Job data is a TYPED REFERENCE only —
 * never an embedded payload (spec §6.3) — so the consumer always re-reads the
 * authoritative source row rather than trusting what shipped on the wire.
 */
export const AI_OPERATOR_COORDINATOR_QUEUE_NAME = 'ai-operator-coordinator';
export const AI_OPERATOR_COORDINATOR_WAKE_JOB_NAME = 'task-wake';

export const aiOperatorTaskWakeJobDataSchema = z.object({
  v: z.literal(1),
  orgId: z.string().min(1),
  taskId: z.string().min(1),
  sourceKind: z.enum(['run', 'intent', 'execution', 'verification', 'user_answer', 'target', 'cancellation']),
  sourceId: z.string().min(1),
  transitionSeq: z.number().int(),
}).strict();
export type AiOperatorTaskWakeJobData = z.infer<typeof aiOperatorTaskWakeJobDataSchema>;

export type BackupQueueJobData = z.infer<typeof backupQueueJobDataSchema>;
export type DiscoveryQueueJobData = z.infer<typeof discoveryQueueJobDataSchema>;
// W02 (#5612): `script-review` queue — structurally identical to
// services/scriptProposals/reviewQueue.ts's `ScriptReviewJobData` (the
// producer's hand-written type); this is the dequeue-boundary parse.
export const scriptReviewQueueJobDataSchema = z.object({
  proposalId: z.string().uuid(),
  orgId: z.string().uuid(),
  attempt: z.number().int().min(0),
}).strict();

export type FdbEntry = z.infer<typeof fdbEntrySchema>;
export type MonitorQueueJobData = z.infer<typeof monitorQueueJobDataSchema>;
export type AutomationQueueJobData = z.infer<typeof automationQueueJobDataSchema>;
export type AutomationAssignmentLevel = z.infer<typeof automationAssignmentLevelSchema>;
export type SensitiveDataQueueJobData = z.infer<typeof sensitiveDataQueueJobDataSchema>;
export type AiAgentQueueJobData = z.infer<typeof aiAgentQueueJobDataSchema>;
export type AgentNotifyRetryQueueJobData = z.infer<typeof agentNotifyRetryQueueJobDataSchema>;
export type FixWatchQueueJobData = z.infer<typeof fixWatchQueueJobDataSchema>;
export type DrExecutionQueueJobData = z.infer<typeof drExecutionQueueJobDataSchema>;
export type RecoveryMediaQueueJobData = z.infer<typeof recoveryMediaQueueJobDataSchema>;
export type VulnSourceSyncJobData = z.infer<typeof vulnSourceSyncSchema>;
export type NvdReimportJobData = z.infer<typeof nvdReimportJobSchema>;
export type ScriptReviewQueueJobData = z.infer<typeof scriptReviewQueueJobDataSchema>;
// W03 (#5612): `script-verify` queue — the dequeue-boundary parse of
// services/scriptProposals/verify.ts's `ScriptVerifyJobData`.
export const scriptVerifyQueueJobDataSchema = z.object({
  proposalId: z.string().uuid(),
  executionId: z.string().uuid(),
  attempt: z.number().int().min(1),
}).strict();
export type ScriptVerifyQueueJobData = z.infer<typeof scriptVerifyQueueJobDataSchema>;
// #8313 W4: `ticket-import` queue, one job per slice of a run (spec
// 2026-10-19 §5.8). Only the slice whose seq equals the run's slice_seq runs.
export const ticketImportSliceJobDataSchema = z.object({
  runId: z.string().uuid(),
  partnerId: z.string().uuid(),
  seq: z.number().int().min(0),
}).strict();
export type TicketImportSliceJobData = z.infer<typeof ticketImportSliceJobDataSchema>;
export type QueueActorMeta = z.infer<typeof queueActorMetaSchema>;
// Note: NOT named RouteEventJobData/DeliverEventJobData — those canonical
// interfaces are hand-written in services/eventDispatchQueue.ts (the
// Task 6 contract surface); these are this file's schema-inferred shapes,
// used for defensive parsing at the dequeue boundary.
export type RouteEventQueueJobData = z.infer<typeof routeEventJobDataSchema>;
export type DeliverEventQueueJobData = z.infer<typeof deliverEventJobDataSchema>;

export function withQueueMeta<T extends Record<string, unknown>>(
  payload: T,
  meta: QueueActorMeta
): T & { meta: QueueActorMeta } {
  return {
    ...payload,
    meta,
  };
}

/**
 * Tool catalog W04 (#5219): the `flow-runs` queue (jobs/flowRunQueue.ts). One
 * job = one run slice. A typed reference only: the runner re-reads the run row
 * (status, lease, resume_seq) and never trusts anything else on the wire.
 */
export const flowRunJobDataSchema = z.object({
  runId: z.string().uuid(),
}).strict();
export type FlowRunJobData = z.infer<typeof flowRunJobDataSchema>;

// The delivery row owns the payload and retry state; Redis carries references only.
export const webhookAttemptJobDataSchema = z.object({
  deliveryId: z.string().uuid(),
  webhookId: z.string().uuid(),
  generation: z.number().int().min(0),
  attemptsMade: z.number().int().min(0),
}).strict();
export type WebhookAttemptJobData = z.infer<typeof webhookAttemptJobDataSchema>;

export const psaTicketingJobDataSchema = z.object({ mappingId: z.string().uuid(), op: z.enum(['create', 'close', 'note']) }).strict();
