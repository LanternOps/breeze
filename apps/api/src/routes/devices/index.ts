import { Hono } from 'hono';
import { assistStartRoutes } from './assistStart';
import { coreRoutes } from './core';
import { siteAssignmentConfirmationRoutes } from './siteAssignmentConfirmation';
import { metricsRoutes } from './metrics';
import { processSamplesRoutes } from './processSamples';
import { softwareRoutes } from './software';
import { commandsRoutes } from './commands';
import { networkIsolationRoutes } from './networkIsolation';
import { cancelRestartRoutes } from './cancelRestart';
import { forceRebootRoutes } from './forceReboot';
import { reattachRoutes } from './reattach';
import { tpmBaselineRoutes } from './tpmBaseline';
import { oemUpdatesRoutes } from './oemUpdates';
import { hardwareRoutes } from './hardware';
import { placementRoutes } from './placement';
import { deviceCircuitsRoutes } from './circuits';
import { alertsRoutes } from './alerts';
import { deviceMonitorsRoutes } from './monitors';
import { anomaliesRoutes } from './anomalies';
import { groupsRoutes } from './groups';
import { deviceGroupStandingRoutes } from './deviceGroupStanding';
import { patchesRoutes } from './patches';
import { brokenInstallsRoutes } from './brokenInstalls';
import { scriptsRoutes } from './scripts';
import { deviceAiOriginRoutes } from './aiOrigin';
import { eventsRoutes } from './events';
import { eventLogsRoutes } from './eventlogs';
import { hardwareHealthRoutes } from './hardwareHealth';
import { timeStatusRoutes } from './timeStatus';
import { deviceWorkloadsRoutes } from './workloads';
import { filesystemSystemCleanupRoutes } from './filesystemSystemCleanup';
import { filesystemRoutes } from './filesystem';
import { sessionsRoutes } from './sessions';
import { diagnosticLogsRoutes } from './diagnosticLogs';
import { tabCountsRoutes } from './tabCounts';
import { attentionCountsRoutes } from './attentionCounts';
import { tpmCoverageRoutes } from './tpmCoverage';
import { watchdogLogsRoutes } from './watchdogLogs';
import { bootMetricsRoutes } from './bootMetrics';
import { deviceRestorePointAttemptsRoutes } from './restorePoints';
import { diagnoseRoutes } from './diagnose';
import { warrantyRoutes } from './warranty';
import { billingRoutes } from './billing';
import { provisionRoutes } from './provision';
import { moveOrgRoutes } from './moveOrg';
import { actuateElevationRoutes } from './actuateElevation';
import { pamReconciliationRoutes } from './pamReconciliation';
import { softwareActionsRoutes } from './softwareActions';
import { homebrewBootstrapRoutes } from './homebrewBootstrap';
import { agentRecoveryRoutes } from './agentRecovery';
import { networkRoutes } from './network';
import { manualRoutes } from './manual';
import { customFieldValuesRoutes } from './customFieldValues';
import { customFieldImportRoutes } from './customFieldImport';
import { linksRoutes } from './links';
import { functionRoutes } from './function';
import { statsRoutes } from './stats';
import { postureRoutes } from './posture';
import { optionsRoutes } from './options';
import { healthRoutes } from './health';
import { removalConfigRoutes } from './removalConfig';
import { bulkLifecycleRoutes } from './bulkLifecycle';
import { bulkSiteRoutes } from './bulkSite';
import { deviceQueryRoutes } from './query';
import { deviceQueryTargetsRoutes } from './queryTargets';
import { deviceQueryExportRoutes } from './queryExport';
import { deviceQueryCountsRoutes } from './queryCounts';
import { deviceQueryFieldsRoutes } from './queryFields';
import { agentRollbackRoutes } from '../agentRollback';

export const deviceRoutes = new Hono();

// Mount the custom-field VALUE routes FIRST. They use per-route auth that also
// accepts an X-API-Key header (issue #2066). Hono attaches a sibling sub-router's
// `.use('*', authMiddleware)` to every route mounted AFTER it, so mounting these
// after the session-only `coreRoutes` would shadow the API-key branch with the
// JWT-only `authMiddleware` and resurrect the 401. Mounting first keeps them
// clear of every later wildcard auth middleware.
deviceRoutes.route('/', customFieldValuesRoutes);

// Mount the RMM custom-field VALUE importer (#3257 W08) immediately after them,
// and BEFORE coreRoutes. Two reasons, both pinned by
// customFieldImport.mountorder.test.ts:
//  - `/custom-fields/import*` is a static path that must not be reached through
//    any later `/:id` matcher.
//  - This router uses PER-ROUTE auth and must never grow a `.use('*')`: a
//    wildcard here would attach to every route mounted after it, and — mounted
//    where it is — would be the same #2066 shadowing of the API-key branch that
//    the comment above exists to prevent.
deviceRoutes.route('/', customFieldImportRoutes);
deviceRoutes.route('/', assistStartRoutes);

// Mount the server-backed selector before coreRoutes so the static `/options`
// path cannot be consumed by core's `GET /:id` matcher.
deviceRoutes.route('/', optionsRoutes);
// Same reason: static `/attention-counts` (#9038) must not reach core's `GET /:id`.
deviceRoutes.route('/', attentionCountsRoutes);
// Same reason: static `/tpm-coverage` (#8318 T1) must not reach core's `GET /:id`.
deviceRoutes.route('/', tpmCoverageRoutes);

deviceRoutes.route('/', healthRoutes);

// Mount provision routes FIRST — `/provision` is a static path under /devices
// that must NOT be eaten by the `/:id` matcher in coreRoutes.
deviceRoutes.route('/', provisionRoutes);

// Mount diagnose routes (POST /:id/diagnose)
deviceRoutes.route('/', diagnoseRoutes);

// Mount groups routes first (they have /groups prefix that could conflict with /:id)
deviceRoutes.route('/', groupsRoutes);

// Mount filesystem routes before core routes so /:id/filesystem resolves cleanly.
deviceRoutes.route('/', filesystemSystemCleanupRoutes);
deviceRoutes.route('/', filesystemRoutes);

// Mount move-org BEFORE core routes — its POST /:id/move-org would collide
// with any future :id-prefixed match in core if registered after.
deviceRoutes.route('/', moveOrgRoutes);
// #8729: POST /:id/force-reboot, the only (step-up) way to force-reboot a device.
deviceRoutes.route('/', forceRebootRoutes);
deviceRoutes.route('/', cancelRestartRoutes);
// #8318 wave 2-2: GET /:id/reinstall-candidates and POST /:id/reattach.
deviceRoutes.route('/', reattachRoutes);
// #8318 wave T2: GET /:id/tpm-baseline and POST /:id/tpm-baseline/mismatch.
deviceRoutes.route('/', tpmBaselineRoutes);
deviceRoutes.route('/', networkIsolationRoutes);

// Mount the network arm of the unified Devices list (#1322) BEFORE core
// routes — `GET /network` is a static path that must not be eaten by the
// `/:id` matcher in coreRoutes.
deviceRoutes.route('/', networkRoutes);

// Mount the manual arm of the unified Devices list (#4622 W02) BEFORE core
// routes — `GET /manual` (and its `/manual/:id/*` children) are static/
// static-prefixed paths that must not be eaten by the `/:id` matcher in
// coreRoutes.
deviceRoutes.route('/', manualRoutes);

// Mount linked-device-profile routes (#2138) BEFORE core — the static
// `/link-groups` paths must not be eaten by the `/:id` matcher in coreRoutes.
deviceRoutes.route('/', linksRoutes);

// Device function (Fleet Designer W02, #5652): GET/PUT /:id/function. Session
// auth via its own `.use('*', authMiddleware)`, like linksRoutes.
deviceRoutes.route('/', functionRoutes);

// Mount fleet stats BEFORE core routes — `GET /stats` is a static path that
// must not be eaten by the `/:id` matcher in coreRoutes.
deviceRoutes.route('/', statsRoutes);

// Mount the fleet posture report (#3244) BEFORE core routes — the static
// `/management-posture/*` paths must not be eaten by the `/:id` matcher
// (which would read `management-posture` as a device id).
deviceRoutes.route('/', postureRoutes);

// Mount the high-power literal sub-resource before core's /:id routes.
deviceRoutes.route('/', agentRollbackRoutes);

// Mount the Remove-dialog config BEFORE core — `/removal-config` is a static
// path that must not be eaten by the `/:id` matcher in coreRoutes.
deviceRoutes.route('/', removalConfigRoutes);

// Mount the bulk lifecycle routes (#2787) BEFORE core — every one of their
// paths starts with the static segment `bulk`, which core's `/:id` matcher
// would otherwise eat (`POST /devices/bulk/restore` would reach core's
// `POST /:id/restore` with the literal id "bulk" and 404). Pinned by
// bulkLifecycle.mountorder.test.ts.
deviceRoutes.route('/', bulkLifecycleRoutes);
// POST /devices/bulk/site (#9796) — same reason: the static `bulk` segment must be matched before
// core's `/:id`. Pinned by bulkLifecycle.mountorder.test.ts.
deviceRoutes.route('/', bulkSiteRoutes);
// POST /devices/query (#13852): the device list endpoint. Static `query` segment, so BEFORE core's
// `/:id`. Pinned by bulkLifecycle.mountorder.test.ts.
deviceRoutes.route('/', deviceQueryRoutes);
// POST /devices/query/targets (#13852 W3a1): "select all matching" resolved for one bulk action.
deviceRoutes.route('/', deviceQueryTargetsRoutes);
// POST /devices/query/export (#13852 W3a1): the device list as CSV, at most 10,000 rows.
deviceRoutes.route('/', deviceQueryExportRoutes);
// POST /devices/query/counts (#13852): counts over the list's matching set, for a page's tiles.
deviceRoutes.route('/', deviceQueryCountsRoutes);
// GET /devices/query/fields (#15690): the device facts the caller may use in lists and groups.
deviceRoutes.route('/', deviceQueryFieldsRoutes);

// Mount core routes (/, /:id, PATCH /:id, DELETE /:id)
// Topology site location W3 (#7887): PUT/DELETE /:id/site-assignment-confirmation ("Keep at <site>").
deviceRoutes.route('/', siteAssignmentConfirmationRoutes);
deviceRoutes.route('/', coreRoutes);

// Mount sub-resource routes
deviceRoutes.route('/', metricsRoutes);
deviceRoutes.route('/', processSamplesRoutes);
// Mount softwareActionsRoutes BEFORE softwareRoutes so the POST /:id/software/update
// + /:id/software/uninstall handlers are registered ahead of any future
// software.ts handlers that might shadow them. Different verbs today (POST vs
// the existing GET /:id/software) means there's no actual conflict, but ordering
// the more-specific paths first matches the existing static-before-:id convention.
deviceRoutes.route('/', softwareActionsRoutes);
deviceRoutes.route('/', softwareRoutes);
deviceRoutes.route('/', commandsRoutes);
deviceRoutes.route('/', hardwareRoutes);
// GET/PUT/DELETE /:id/placement — physical placement (room/rack/U), #8134.
deviceRoutes.route('/', placementRoutes);
// GET /:id/circuits — WAN circuits and interfaces of a device (read only), #8134.
deviceRoutes.route('/', deviceCircuitsRoutes);
// GET /:id/groups — the device's groups, whether their jobs run on it, and its admission state (read only), #14588.
deviceRoutes.route('/', deviceGroupStandingRoutes);
deviceRoutes.route('/', alertsRoutes);
// #6371 W05c2: GET /:id/monitors — effective monitors for the device page.
deviceRoutes.route('/', deviceMonitorsRoutes);
deviceRoutes.route('/', anomaliesRoutes);
deviceRoutes.route('/', patchesRoutes);
// #14129: apps a winget update left missing (repair, re-check, dismiss).
deviceRoutes.route('/', brokenInstallsRoutes);
// #11065 W04: POST /:id/oem-updates/run (Run vendor updates), GET status and history.
deviceRoutes.route('/', oemUpdatesRoutes);
deviceRoutes.route('/', scriptsRoutes);
// #5022 W02: GET /:id/ai-origin, GET /:id/ai-activity. :id-prefixed, so
// mounting order relative to coreRoutes is immaterial (only STATIC paths
// need to precede coreRoutes' /:id matcher) — placed beside scriptsRoutes
// since both surfaces read AI-dispatched script/command history.
deviceRoutes.route('/', deviceAiOriginRoutes);
deviceRoutes.route('/', eventsRoutes);
deviceRoutes.route('/', eventLogsRoutes);
deviceRoutes.route('/', hardwareHealthRoutes);
deviceRoutes.route('/', timeStatusRoutes);
deviceRoutes.route('/', deviceWorkloadsRoutes);
deviceRoutes.route('/', sessionsRoutes);
deviceRoutes.route('/', diagnosticLogsRoutes);
deviceRoutes.route('/', watchdogLogsRoutes);
deviceRoutes.route('/', tabCountsRoutes);
deviceRoutes.route('/', warrantyRoutes);
// #3205 W06: GET /:id/billing. :id-prefixed, so it cannot be shadowed by core's
// /:id matcher — mounted here with the other sub-resources, and pinned by
// index.test.ts so a later static sibling cannot silently reorder it.
deviceRoutes.route('/', billingRoutes);
deviceRoutes.route('/', bootMetricsRoutes);
// #4759 W08: GET /:id/restore-point-attempts (System Restore request ledger, read-only).
// :id-prefixed, so it cannot be shadowed by core's /:id matcher.
deviceRoutes.route('/', deviceRestorePointAttemptsRoutes);
deviceRoutes.route('/', actuateElevationRoutes);
deviceRoutes.route('/', pamReconciliationRoutes);
deviceRoutes.route('/', homebrewBootstrapRoutes);
// #9234 step 1: POST /:id/agent-recovery (watchdog restart/start of the agent).
deviceRoutes.route('/', agentRecoveryRoutes);

// Re-export helpers and schemas for potential use elsewhere
export * from './helpers';
export * from './schemas';
