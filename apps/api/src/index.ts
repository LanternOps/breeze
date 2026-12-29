// First: a stop request is answered from here on. #15349.
import { startupStopGuard } from './config/stopWhileStarting';
import { config as loadDotenv } from 'dotenv';
loadDotenv({ quiet: true });
// Canonicalize NODE_ENV before any module reads it (some routes/services gate
// on `NODE_ENV === 'production'` at import time). Must stay directly after
// dotenv so .env is loaded first. See #917 (L-6).
import './config/normalizeNodeEnv';
// An empty CLAUDE_CONFIG_DIR (compose `${VAR:-}`) must read as unset for the Agent SDK. #9133.
import './config/normalizeClaudeConfigDir';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { installPerRouteMaxPayload } from './services/wsMaxPayload';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { prettyJSON } from 'hono/pretty-json';
import { secureHeaders } from 'hono/secure-headers';

import { securityMiddleware } from './middleware/security';
import { exceptPathPrefix } from './middleware/pathExemption';
import { requestPathLogger } from './middleware/requestPathLogger';
import { notFoundResponse } from './middleware/notFoundResponse';
import { agentAdmission } from './middleware/agentAdmission';
import { publicAuthPoolLane } from './middleware/poolLane';
import { currentRefusingLevel, startAdmissionControl, stopAdmissionControl } from './services/admission/admissionRuntime';
import { publishServingState, startInstanceRegistry, stopInstanceRegistry } from './services/instanceRegistry';
import { createGlobalBodyLimitMiddleware } from './middleware/bodyLimitGate';
import { globalRateLimit, registerGlobalRateLimitSkipPrefix } from './middleware/globalRateLimit';
import { apiSlotRouting } from './middleware/apiSlotRouting';
import { exceptTunnelSurface, isTunnelSurface, tunnelHostClassifier, tunnelHostDispatch } from './middleware/tunnelHostDispatch';
import { tunnelHostRoutes } from './routes/tunnelHost';
import { authRoutes } from './routes/auth';
import { accountDeletionAdminRoutes } from './routes/auth/accountDeletion';
import { configRoutes } from './routes/config';
import { externalServicesRoutes } from './routes/externalServices';
import { agentRoutes } from './routes/agents';
import { deviceRoutes } from './routes/devices';
import { timeStatusRoutes } from './routes/timeStatus';
import { pamRoutes } from './routes/pam';
import { scriptRoutes } from './routes/scripts';
import { scriptLibraryRoutes } from './routes/scriptLibrary';
import { automationRoutes, automationWebhookRoutes } from './routes/automations';
import { monitorDefinitionRoutes } from './routes/monitorDefinitions';
import { alertRoutes } from './routes/alerts';
import { alertTemplateRoutes } from './routes/alertTemplates';
import { ticketsRoutes } from './routes/tickets';
import { callerVerificationRoutes } from './routes/callerVerification';
import { endpointMessageRoutes } from './routes/endpointMessages';
import { mailboxRoutes } from './routes/tickets/mailboxConnect';
import { catalogRoutes } from './routes/catalog';
import { emailWebhookRoutes } from './routes/tickets/emailWebhook';
import { invoiceRoutes } from './routes/invoices';
import { quoteRoutes } from './routes/quotes';
import { quotesPublicRoutes } from './routes/quotesPublic';
import { agreementsPublicRoutes } from './routes/agreementsPublic';
import { routeReferrerPolicyWins } from './middleware/routeReferrerPolicy';
import { invoicesPublicRoutes } from './routes/invoicesPublic';
import { stripeConnectRoutes } from './routes/stripeConnect';
import { stripeWebhookRoutes } from './routes/webhooks/stripe';
import { quickbooksWebhookRoutes } from './routes/webhooks/quickbooks';
import { xeroWebhookRoutes } from './routes/webhooks/xero';
import { resendWebhookRoutes } from './routes/webhooks/emailProvider';
import { edrWebhookRoutes } from './routes/webhooks/edr';
import { flowWebhookRoutes } from './routes/flowWebhooks';
import { invoiceAssemblyRoutes } from './routes/invoices/assembly';
import { invoiceSettingsRoutes } from './routes/invoices/settings';
import { billingPaymentSettingsRoutes } from './routes/billingPaymentSettings';
import { ticketApprovalSettingsRoutes } from './routes/tickets/approvalSettings';
import { ticketApprovalRoutes } from './routes/tickets/approvals';
import { autopayRoutes } from './routes/autopay';
import { mountAutopayChargingRoutes } from './routes/autopay/mount';
import { publicAutopayRoutes } from './routes/autopay/public';
import { portalPaymentMethodRoutes } from './routes/portal/paymentMethods';
import { contractRoutes } from './routes/contracts';
import { timeEntriesRoutes } from './routes/timeEntries';
import { billingProfilesRoutes } from './routes/billingProfiles';
import { ticketCategoriesRoutes } from './routes/ticketCategories';
import { ticketConfigRoutes } from './routes/ticketConfig';
import { businessCalendarRoutes } from './routes/businessCalendars';
import { ticketRoutingRuleRoutes } from './routes/tickets/routingRules';
import { ticketResponseTemplateRoutes } from './routes/tickets/ticketResponseTemplates';
import { ticketFormRoutes } from './routes/tickets/forms';
import { serviceCatalogRoutes } from './routes/tickets/serviceCatalog';
import { tenantVariableRoutes } from './routes/tenantVariables';
import { orgRoutes } from './routes/orgs';
import { orgMergeRoutes } from './routes/orgMerge';
import { orgArchiveRoutes } from './routes/orgArchive';
import { orgSummaryRoutes } from './routes/orgSummary';
import { siteSummaryRoutes } from './routes/siteSummary';
import { siteAppliedPoliciesRoutes } from './routes/siteAppliedPolicies';
import { orgAccountReadinessRoutes } from './routes/orgAccountReadiness';
import { serviceDeliverableRoutes } from './routes/serviceDeliverables';
import { deliverableTemplateRoutes } from './routes/deliverableTemplates';
import { ticketChecklistTemplateRoutes } from './routes/ticketChecklistTemplates';
import { orgDocumentRoutes } from './routes/orgDocuments';
import { trustPageRoutes } from './routes/trustPage';
import { trustPagePublicRoutes } from './routes/trustPagePublic';
import { trustPageAttestationRoutes } from './routes/trustPageAttestation';
import { byTrustCrossOriginPath } from './middleware/trustCrossOrigin';
import { bySameOriginFramePath, isSameOriginFramePath } from './middleware/sameOriginFrame';
// Trust Center W2 (#8770) — W02a stub routers, filled by W02b/d/f/g.
import { trustPageDeclarationRoutes } from './routes/trustPageDeclarations';
import { trustPageContentRoutes } from './routes/trustPageContent';
import { trustPageAccessRoutes } from './routes/trustPageAccess';
import { trustAccessPublicRoutes } from './routes/trustAccessPublic';
import { portalScimRoutes } from './routes/portalScim';
import { trustPageTemplateRoutes } from './routes/trustPageTemplate';
import { orgKeyDateRoutes } from './routes/orgKeyDates';
import { oauthRoutes } from './routes/oauth';
import { wellKnownRoutes } from './routes/oauthWellKnown';
import { oauthInteractionRoutes } from './routes/oauthInteraction';
import { connectedAppsRoutes } from './routes/connectedApps';
import { userRoutes } from './routes/users';
import { orgUserRoutes } from './routes/orgUsers';
import { userMoveToOrgRoutes } from './routes/userMoveToOrg';
import { userListPreferenceRoutes } from './routes/userListPreferences';
import { userDashboardGroupRoutes } from './routes/userDashboardGroups';
import { roleRoutes } from './routes/roles';
import { permissionsCatalogRoutes } from './routes/permissionsCatalog';
import { auditLogRoutes } from './routes/auditLogs';
import { backupRoutes } from './routes/backup';
import { edrRoutes } from './routes/edr';
import { connectionHealthRoutes } from './routes/connectionHealth';
import { emailUnsubscribeRoutes } from './routes/emailUnsubscribe';
import { reportRoutes } from './routes/reports';
import { incidentRoutes } from './routes/incidents';
import { searchRoutes } from './routes/search';
import { logsRoutes } from './routes/logs';
import { remoteRoutes } from './routes/remote';
import { apiKeyRoutes } from './routes/apiKeys';
import { servicePrincipalRoutes } from './routes/servicePrincipals';
import { partnerServicePrincipalRoutes } from './routes/partnerServicePrincipals';
import { migrationWindowRoutes } from './routes/migrationWindows';
import { ticketImportRoutes } from './routes/ticketImports';
import { partnerApiRoutes } from './routes/partnerApi';
import { enrollmentKeyRoutes, publicEnrollmentRoutes, publicShortLinkRoutes } from './routes/enrollmentKeys';
import { installerRoutes } from './routes/installer';
import { supportPublicRoutes } from './routes/supportPublic';
import { callerVerifyPublicRoutes } from './routes/callerVerifyPublic';
import { ssoRoutes } from './routes/sso';
import { partnerLoginBrandingRoutes } from './routes/partnerLoginBranding';
import { preAssignmentRoutes } from './routes/preAssignment';
import { docsRoutes } from './routes/docs';
import { accessReviewRoutes } from './routes/accessReviews';
import { webhookRoutes } from './routes/webhooks';
import { policyRoutes } from './routes/policyManagement';
import { configPolicyRoutes } from './routes/configurationPolicies';
import { psaRoutes } from './routes/psa';
import { patchRoutes } from './routes/patches/index';
import { oemUpdatesFleetRoutes } from './routes/oemUpdates/fleet';
import { thirdPartyCatalogRoutes } from './routes/thirdPartyCatalog';
import { patchPolicyRoutes } from './routes/patchPolicies';
import { updateRingRoutes } from './routes/updateRings';
import { mobileRoutes } from './routes/mobile';
import { approvalRoutes } from './routes/approvals';
import { actionIntentsRoutes } from './routes/actionIntents';
import { authenticatorRoutes, approverDevicesRoutes } from './routes/authenticator';
import { lifecycleRoutes, lifecycleAdminRoutes } from './routes/lifecycle';
import { mobileDeviceBlockedMiddleware } from './middleware/mobileDeviceBlocked';
import { analyticsRoutes } from './routes/analytics';
import { fleetFindingsRoutes } from './routes/fleetFindings';
import { discoveryRoutes } from './routes/discovery';
import { discoveryAssetProbeRoutes } from './routes/discoveryAssetProbe';
import { discoveryAssetPlacementRoutes } from './routes/discoveryAssetPlacement';
import { discoveryAssetCircuitsRoutes } from './routes/discoveryAssetCircuits';
import { monitoringAssetMetricsRoutes } from './routes/monitoringAssetMetrics';
import { monitoringPrintersRoutes } from './routes/monitoringPrinters';
import { topologyRoutes } from './routes/topology';
import { circuitRoutes } from './routes/circuits';
import { networkBaselineRoutes } from './routes/networkBaselines';
import { networkChangeRoutes } from './routes/networkChanges';
import { portalRoutes } from './routes/portal';
import { clientAiRoutes } from './routes/clientAi';
import { officeAddinRoutes } from './routes/officeAddin';
import { pluginRoutes } from './routes/plugins';
import { maintenanceRoutes } from './routes/maintenance';
import { securityRoutes } from './routes/security';
import { cisHardeningRoutes } from './routes/cisHardening';
import { reliabilityRoutes } from './routes/reliability';
import { userRiskRoutes } from './routes/userRisk';
import { snmpRoutes } from './routes/snmp';
import { monitorRoutes } from './routes/monitors';
import { monitoringRoutes } from './routes/monitoring';
import { auditBaselineRoutes } from './routes/auditBaselines';
import { softwareRoutes } from './routes/software';
import { softwareBuiltinPackagesRoutes } from './routes/softwareBuiltinPackages';
import { softwareDeploymentRequestRoutes } from './routes/softwareDeploymentRequests';
import { softwarePoliciesRoutes } from './routes/softwarePolicies';
import { vulnerabilityRoutes, vulnerabilitySyncRoutes } from './routes/vulnerabilities';
import { systemRoutes } from './routes/system';
import { systemToolsRoutes } from './routes/systemTools';
import { navCountRoutes } from './routes/navCounts';
import { notificationRoutes } from './routes/notifications';
import { metricsRoutes, metricsMiddleware } from './routes/metrics';
import { groupRoutes } from './routes/groups';
import { integrationRoutes } from './routes/integrations';
import { partnerRoutes } from './routes/partner';
import { partnerTrustRoutes } from './routes/partnerTrust';
import { partnerSendingDomainsRoutes } from './routes/partnerSendingDomains';
import { partnerDeviceCapacityRoutes } from './routes/partnerDeviceCapacity';
import { networkKnownGuestsRoutes } from './routes/networkKnownGuests';
import { tagRoutes } from './routes/tags';
import { customFieldRoutes } from './routes/customFields';
import { customFieldImportRoutes } from './routes/customFieldImport';
import { filterRoutes } from './routes/filters';
import { deploymentRoutes } from './routes/deployments';
import { createAgentWsRoutes, listDrainableAgentSockets } from './routes/agentWs';
import { createTerminalWsRoutes } from './routes/terminalWs';
import { createDesktopWsRoutes } from './routes/desktopWs';
import { createTunnelWsRoutes } from './routes/tunnelWs';
import { tunnelHttpRoutes } from './routes/tunnelHttp';
import { createEventWsRoutes, createEventWsTicketRoute } from './routes/eventWs';
import { tunnelRoutes, vncExchangeRoutes, vncViewerRoutes } from './routes/tunnels';
import { agentVersionRoutes } from './routes/agentVersions';
import { viewerRoutes } from './routes/viewers';
import { aiRoutes } from './routes/ai';
import { aiScriptProposalRoutes } from './routes/ai/scriptProposals';
import { aiScriptPolicyRoutes } from './routes/ai/scriptPolicy';
import { partnerAiScriptPolicyRoutes } from './routes/partnerAiScriptPolicy';
import { aiDataPolicyRoutes } from './routes/ai/dataPolicy';
import { partnerAiDataPolicyRoutes } from './routes/partnerAiDataPolicy';
import { aiModelsRoutes } from './routes/aiModels';
import { aiAgentsRoutes } from './routes/aiAgents';
import { aiArtifactRoutes } from './routes/aiArtifacts';
import { aiAgentSchedulesRoutes } from './routes/aiAgentSchedules';
import { aiAgentWispTrustRoutes } from './routes/aiAgentWispTrust';
import { fleetDesignRoutes } from './routes/fleetDesign';
import { patchPlanRoutes } from './routes/patchPlan';
import { aiOperatorTasksRoutes } from './routes/aiOperatorTasks';
import { wispRoutes } from './routes/wisp';
import { wispMemoryRoutes } from './routes/wisp/memory';
import { scriptAiRoutes } from './routes/scriptAi';
import { mcpServerRoutes, initMcpBootstrapForStartup } from './routes/mcpServer';
import { mountInviteLandingRoutes } from './modules/mcpInvites';
import { devPushRoutes } from './routes/devPush';
import { helperRoutes } from './routes/helper';
import { playbookRoutes } from './routes/playbooks';
import { remediationSuggestionRoutes } from './routes/remediationSuggestions';
import { fixMemoryRoutes } from './routes/fixMemory';
import { seedBuiltInPlaybooks } from './services/builtInPlaybooks';
import { ensureSystemLibraryScripts } from './services/systemScriptLibrary';
import { runLegacyAlertingRetirement, LEGACY_ALERTING_RETRY_DELAYS_MS } from './services/monitors/conversion/retirementSweep';
import { ensureBuiltInMonitorsForAllPartners } from './services/monitors/builtInMonitors';
import { refreshPinnedBuiltinPackages } from './services/builtinDeploymentPackages';
import { sealUnsealedSettingsSecrets } from './services/settingsSecretBackfill';
import { reportableCutoverError } from './services/aiModels/registryCutover';
import { runEnvOpenAiBootstrapAtBoot } from './services/aiModels/envOpenAiBootstrap';
import { registerGatewayConnectionCheck } from './services/aiModels/gatewayConnectionState';
import { sealUnsealedBackupProviderConfigs } from './services/backupProviderConfigBackfill';
import { hashLegacyInstallerBootstrapTokens } from './services/installerBootstrapTokenHashBackfill';
import { runCachedInviteSealing } from './services/cachedInviteSealing';
import { safeErrorMessage } from './services/aiModels/safeDbError';
import { baselineCredentialHistory } from './services/backupStorageCredentialHistory';
import { runStartupTaskWithRetry } from './services/startupTaskRetry';
import { runBootSeed } from './db/bootSeedLock';
import { seedDefaultAuditBaselines } from './services/auditBaselineService';
import { changesRoutes } from './routes/changes';
import { dnsSecurityRoutes } from './routes/dnsSecurity';
import { sentinelOneRoutes } from './routes/sentinelOne';
import { softwareInventoryRoutes } from './routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from './routes/softwareInventoryRemoval';
import { huntressRoutes } from './routes/huntress';
import { cippRoutes } from './routes/cipp';
import { documentationRoutes } from './routes/documentation';
import { pax8Routes } from './routes/pax8';
import { pax8OrderRoutes } from './routes/pax8Orders';
import { unifiRoutes } from './routes/unifi';
import { accountingRoutes } from './routes/accounting';
import { sensitiveDataRoutes } from './routes/sensitiveData';
import { peripheralControlRoutes } from './routes/peripheralControl';
import { c2cRoutes, m365CallbackRoute } from './routes/c2c';
import { googleRoutes } from './routes/google';
import { m365ActionsConsentCallbackRoutes, m365ConsentCallbackRoutes } from './routes/m365ConsentCallback';
import { m365CustomerGraphActionsRoutes } from './routes/m365CustomerGraphActions';
import { m365CustomerGraphReadRoutes } from './routes/m365CustomerGraphRead';
import { m365Routes } from './routes/m365';
import { onedriveRoutes } from './routes/onedrive';
import { drRoutes } from './routes/dr';
import { adminRoutes } from './routes/admin';
import { extensionsAdminRoutes } from './routes/extensionsAdmin';
import { extensionsWebRoutes } from './routes/extensionsWeb';
import { internalSyntheticRoutes } from './routes/internal/synthetic';
import { internalPatchAdvisoryExportRoutes } from './routes/internal/patchAdvisoryExport';
import { toolSourcesRoutes } from './routes/toolSources';
import { flowsRoutes } from './routes/flows';
import { bootstrapPlatformAdmins } from './services/platformAdminBootstrap';
import { reportStalePamRuleTiers } from './services/pamRuleTierDriftCheck';
import {
  captureException,
  captureMessage,
  flushSentry,
  initSentry,
  setConnectTimeoutClassifier,
} from './services/sentry';
import {
  getEventLoopStarvationThresholdMs,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from './services/eventLoopMonitor';
import { createStarvationReporter } from './services/eventLoopStarvationReporter';
import {
  getConnectTimeoutStarvationThresholdMs,
  safeDiagnoseConnectTimeout,
} from './services/postgresConnectTimeout';
import {
  getDbPoolHealthMinTimeouts,
  getDbPoolHealthWindowMs,
  startDbPoolHealthMonitor,
  startWedgedBackendMonitor,
  stopWedgedBackendMonitor,
  stopDbPoolHealthMonitor,
} from './db/dbPoolHealthMonitor';
import { getWedgedBackendMinAgeMs } from './db/wedgedBackends';
import { startPolicyPredicatePass, type PolicyPredicatePassHandle } from './db/policyPredicatePass';
import { startAutoPrepareCounting, withoutAutoPrepareCounting } from './db/autoPrepare';
import {
  startReadOnlySessionRecovery,
  stopReadOnlySessionRecovery,
} from './db/readOnlySessionRecovery';
import { stopDeferredWrites } from './db/deferUntilWritable';
import { startRedisMemoryMonitor, stopRedisMemoryMonitor } from './services/redisMemoryMonitor';
import { isBenignRejection, isRecoverablePostgresConnectionTeardown } from './services/rejectionSuppressions';
import { partnerGuardWithExemptions } from './middleware/partnerGuard';
import { buildHealthPayload } from './services/versionInfo';
import { servingProbe, servingStatus, type ServingState } from './routes/servingProbe';
import { mountApiProcessDrain } from './routes/apiProcessDrain';
import { closeAgentSocketsForShutdown, getApiProcessDrain } from './services/apiProcessDrain';
import { resolveAdmissionConfig } from './services/admission/admissionConfig';
import { holdsRemoteSessions } from './routes/agentMoveTeardown';
import { INSTANCE_ID } from './services/instanceIdentity';
import { warnOnVersionMismatch } from './services/versionMismatch';
import {
  setWorkerReadinessTransitionHandler,
  workerReadinessRegistry,
} from './services/workerReadinessRegistry';
import {
  consumersForInitializer,
  declareExpectedConsumers,
} from './jobs/workerReadinessManifest';

// Workers
//
// wave 3.5d-b (#4086): the 104 static `initialize*`/`shutdown*` imports that
// used to live here are gone — `services/workerRegistry.ts` lazy-loads each
// one's module only when its entry is actually selected for the running
// role, so this file's own import closure no longer has to pull in the
// entire worker-module graph. The handful of imports below are the
// "phase 2 specials" that stay directly in index.ts (not registry entries):
// the event-dispatch/relay consumers, which have their own role gating
// distinct from the registry's placement filter. The registry closes the
// webhook-delivery BullMQ worker during its shutdown phase.
import {
  startRegisteredWorkers,
  startRedisIndependentWorkers,
  buildWorkerShutdownTasks,
} from './services/workerRegistry';
import { registerAiAgentEnqueuer } from './jobs/aiAgentEnqueuer';
import { backfillC2cConnectionSecrets } from './services/c2cSecrets';
import { backfillDefaultPatchSchedules } from './jobs/patchScheduleBackfill';
import { reconcileDecommissionedDynamicMemberships } from './jobs/decommissionedGroupMembershipReconcile';
import { registerAllEventSubscribers } from './services/eventSubscribers';
import { registerTopologyPhysicalAuthorities } from './services/topology/physicalAuthorities';
import { initializeDeviceEventHandlers } from './events/deviceEvents';
import { warmBreezeToolSurface } from './services/aiAgentSdkTools';
import { buildWebhookFanoutDeps } from './services/webhookFanoutDeps';
import { closeRedis, getRedis, isRedisAvailable } from './services/redis';
import { getClusterCacheBus } from './services/clusterCacheBus';
import { isRedisConfigured } from './services/sharedStateBackend';
import { shutdownEventDispatcher } from './services/eventDispatcher';
import { shutdownChatRunBridge } from './services/workspace/chatRunBridge';
import { initializeEventDispatchWorker, shutdownEventDispatchWorker } from './jobs/eventDispatchWorker';
import { shutdownEventDispatchQueue } from './services/eventDispatchQueue';
import {
  claimAgentCommandRelayShard,
  initializeAgentCommandRelayWorker,
  releaseAgentCommandRelayClaim,
  shutdownAgentCommandRelayWorker,
  startAgentCommandRelayRecovery,
  stopAgentCommandRelayRecovery,
} from './jobs/agentCommandRelayWorker';
import { shutdownAgentCommandRelayQueue } from './services/agentCommandRelay';
import { stopAgentReconnectGrace } from './services/agentReconnectGrace';
import { pendingAgentStops, stopAgentStopDelivery } from './services/agentStopDelivery';
import { startAgentDisconnectSubscriber, stopAgentDisconnectSubscriber } from './services/agentDisconnectSubscriber';
import { startClusterWaiterSubscriber, stopClusterWaiterSubscriber } from './services/clusterWaiters';
import { startAgentSocketRecheck, stopAgentSocketRecheck } from './services/agentSocketRecheck';
import { startCommandReconcileSweep, stopCommandReconcileSweep } from './jobs/commandReconcileSweep';
import { AI_AGENTS_ENABLED, abuseSignalsEnabled, breezeApiSlots, breezeInstanceSlot, breezeRole, eventDispatchMode } from './config/env';
import { wispActingInputsSummary, wispEnabled } from './config/env';
import { installWispGrantHooks } from './services/wisp/grantLifecycle';
import { logAiAgentsSubsystemState } from './services/aiAgents/subsystemState';
import { startPlatformModelSnapshotRefresher, warnOnUnsupportedPlatformInferenceGeo } from './services/aiModels/platformModels';
import { partnerTrustMode } from './config/partnerTrustMode';
import { isPartnerLaneConfigured } from './services/emailDomains/config';
import { auditChainVerifyEnabled } from './config/auditChainVerify';
import { getEventBus } from './services/eventBus';
import { writeAuditEvent } from './services/auditEvents';
import { drainAuditRetryQueue, runWithAuditRequestTracking } from './services/auditService';
import { drainAuditWritesForShutdown } from './services/refusalAuditAggregator';
import { runShutdownPhases, workersShutdownPhase } from './services/shutdownPhases';
import { drainLlmEgressQueue } from './services/llm/llmEgressRecorder';
import { closeModelGateway } from './services/aiModels/gateway/server';
import { CORS_MIDDLEWARE_OPTIONS } from './services/corsPolicy';
import { validateConfig } from './config/validate';
import { startTurnPreflight } from './services/system/connections/turnPreflight';
import { initializeDatabaseForStartup } from './db/databaseStartup';
import { observeReadOnlyProbeResult, TRANSACTION_READ_ONLY_PROBE_SQL } from './db/readOnlyDatabase';
import { installReadOnlyLogThrottle } from './db/readOnlyLogThrottle';
import { startDbStorageSampler, stopDbStorageSampler } from './services/dbStorageMetrics';
import { startMetricStorageSampler, stopMetricStorageSampler } from './services/metricsStore';
import { clearPermissionCache } from './services/permissions';
import { loadBuiltinExtensions } from './extensions/builtinExtensions';
import { extensionContributionRegistry } from './extensions/contributionRegistry';
import { createExtensionStateStore } from './extensions/stateStore';
import { mountExtensionGatewayWithEnabledGate } from './extensions/enabledGate';
import {
  attributeExtensionError,
  extensionRootsSnapshot,
} from './extensions/faultAttribution';
import {
  isBinarySyncDeferred,
  scheduleGithubSyncRetry,
  stopDeferredBinarySyncRetry,
  stopGithubSyncRetry,
  syncBinaries
} from './services/binarySync';
import { syncBuiltinYaraPack } from './services/yaraBuiltinPack';
import { startRegularMsiCacheWarmer } from './services/installerBuilder';
import * as dbModule from './db';
import { webhookDeliveries } from './db/schema';
import { resolveFallbackOrgId } from './services/auditFallbackOrg';
import { ne, sql } from 'drizzle-orm';
import { envInt } from './utils/envInt';
import { registerAllEffectProbes } from './services/aiOperator/effectProbes/bootstrap';
import {
  createReadinessEvaluator,
  type WorkerInitPhase
} from './services/readiness';
import { createReadinessHandler } from './routes/readiness';
import { dbSaturationResponse } from './middleware/dbSaturationResponse';
import { dbStatementTimeoutResponse } from './middleware/dbStatementTimeoutResponse';
import { filterValueErrorResponse } from './middleware/filterValueErrorResponse';
import { httpExceptionResponse } from './middleware/httpExceptionResponse';
import { resolveReadinessTiming } from './config/readinessConfig';
import { applyHttpServerTimeouts } from './config/httpServerTimeouts';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

function envFlag(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return defaultValue;

  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

const REQUIRE_DB_ON_STARTUP = envFlag('REQUIRE_DB_ON_STARTUP', true);
const REQUIRE_REDIS_ON_STARTUP = envFlag(
  'REQUIRE_REDIS_ON_STARTUP',
  (process.env.NODE_ENV ?? 'development') === 'production'
);

export const app = new Hono();

/**
 * Boot-time connectivity results. These drive the startup fail-fast gate and
 * the decision to start Redis-backed workers. They deliberately do NOT answer
 * `/ready` — that used to be exactly the bug (#2974): the snapshot was taken
 * once during boot, and whichever way the race with worker registration landed
 * was latched for the process lifetime.
 */
const startupChecks = {
  dbOk: false,
  redisOk: false
};

/** How far boot-time worker initialisation has progressed. */
let workerInitPhase: WorkerInitPhase = 'pending';

/**
 * Readiness cache lifetime.
 *
 * `/ready` is unauthenticated and exempt from the global rate limiter
 * (`SKIP_PATHS` in `middleware/globalRateLimit.ts`, so load-balancer probes
 * aren't throttled). An uncached live check would therefore let any anonymous
 * caller drive one Postgres `select 1` plus one Redis `PING` per request. The
 * TTL bounds that to a single probe pair per window regardless of request rate,
 * while staying far below any realistic uptime-check interval so a genuine
 * outage still surfaces within seconds.
 *
 * Clamped rather than trusted: a negative value would silently disable the
 * amplification defence, and an over-large one would re-create #2974 in slow
 * motion by latching the answer for minutes.
 */
const readinessTiming = resolveReadinessTiming(
  process.env,
  (name, requested, effective) => {
    console.warn(`[ready] ${name}=${requested} clamped to ${effective}ms`);
  },
);

/**
 * One-shot guard for the "Redis came back but boot never started the workers"
 * state. It is terminal until restart and its payload
 * (`{db:true, redis:true, workers:false}`) is indistinguishable from #2974, so
 * the explanation has to reach logs and Sentry rather than only a 503 body.
 */
let warnedWorkersNeverStarted = false;

/**
 * #14533 (the decision on #14260): both readiness database probes in one
 * context with one interactive permit, its acquisition bounded by the probe
 * deadline and its statements (and idle time inside the transaction) by the
 * same limit on the server. One per process. The whole context, COMMIT
 * included, is bounded by twice that (readinessTiming.dbProbeDeadlineMs), the
 * evaluator's own deadline for it:
 * past it the permit is released and the backend terminated, so the next
 * evaluation runs a fresh probe. `checkDatabaseConnectivity` and
 * `checkDatabaseReadOnly` join the context it opens.
 */
const readinessDbProbeContext = <T>(work: () => Promise<T>): Promise<T> => {
  // Read at call time, like runWithSystemDbAccess above: a test's partial mock
  // of ./db may not define it (vitest throws on reading a missing mock export),
  // and then each probe opens its own context.
  let withProbeContext: typeof dbModule.withReadinessProbeDbContext | undefined;
  try {
    withProbeContext = dbModule.withReadinessProbeDbContext;
  } catch {
    withProbeContext = undefined;
  }
  if (typeof withProbeContext !== 'function') return work();
  return withProbeContext(work, {
    acquireTimeoutMs: readinessTiming.probeTimeoutMs,
    statementTimeoutMs: readinessTiming.probeTimeoutMs,
    deadlineMs: readinessTiming.dbProbeDeadlineMs,
  });
};

const readiness = createReadinessEvaluator({
  checkDb: () => checkDatabaseConnectivity(),
  checkDbReadOnly: () => checkDatabaseReadOnly(),
  dbProbeContext: readinessDbProbeContext,
  binarySyncPending: () => isBinarySyncDeferred(),
  checkRedis: () => checkRedisConnectivity(),
  workerRegistry: workerReadinessRegistry,
  workersInitialized: () => {
    if (workerInitPhase === 'skipped-no-redis' && !warnedWorkersNeverStarted) {
      warnedWorkersNeverStarted = true;
      const message =
        'Redis is reachable again, but this process skipped worker startup because Redis was down at boot. ' +
        'No queues are being consumed and /ready will stay not-ready until the API restarts.';
      console.error(`[ready] ${message}`);
      captureException(new Error(`[ready] ${message}`));
    }

    return workerInitPhase === 'started';
  },
  isShuttingDown: () => shutdownInProgress,
  requireRedis: REQUIRE_REDIS_ON_STARTUP,
  ttlMs: readinessTiming.ttlMs,
  probeTimeoutMs: readinessTiming.probeTimeoutMs,
  onProbeFailure: (probeName, error) => {
    console.error(`[ready] ${probeName} probe failed:`, error);
    captureException(error instanceof Error ? error : new Error(String(error)));
  }
});
setWorkerReadinessTransitionHandler(() => readiness.invalidate());

// Create WebSocket helpers (must be done before routes are registered)
const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app });
// One WebSocketServer instance serves every upgrade route below (terminal,
// desktop signaling, tunnel relay, event stream, agent ingest) with no
// per-route hook for `maxPayload`, so the `ws` library default of 100 MiB
// would otherwise apply everywhere. Size it per route instead.
installPerRouteMaxPayload(wss);

// Global middleware
// FIRST, deliberately: `http_requests_total` / `http_request_duration_seconds`
// are the SOC 2 A1.1 capacity signals, and they should measure the whole
// server-side cost of a request — rate limiting and body-limit rejections
// included — not just the time spent inside a route handler. Registering it here
// is also what fixes the underlying gap: the middleware existed and was tested,
// but was never mounted, so neither series appeared in a production scrape.
app.use('*', metricsMiddleware);
app.use('*', requestPathLogger());
// W08 (#8147): agent admission control. Directly after the request logger so a
// refusal is still counted (metricsMiddleware) and logged with its reason, and
// before everything that costs: secure headers, the body-limit gate, the Redis
// round trip in globalRateLimit, the partner guard, agent auth's DB transaction
// and any body read. O(1), no I/O, never inside a DB context. A pass-through
// until the admission controller starts, and in BREEZE_ADMISSION_MODE=off.
app.use('*', agentAdmission());
// Network Proxy host mode (spec 2026-10-06 §3): classify by Host + the Caddy
// tunnel-site assertion. Runs after metrics/logging (they cover tunnel traffic)
// and before every app header/CORS middleware (those skip tunnel surfaces).
app.use('*', tunnelHostClassifier());
// #8840: pre-auth sign-in routes (/api/v1/auth/*: login, refresh, MFA; public
// SSO; portal login) take the interactive lane, sub-capped, so sign-in still
// works while agent ingest saturates the DB pool. Authenticated routes get their lane from their
// auth middleware; anything else is background (middleware/poolLane.ts).
// After the classifier, because it matches on method + path only: on a tunnel
// host those are the device's own paths, and they stay background.
app.use('*', exceptTunnelSurface(publicAuthPoolLane()));

// The tunnel-http proxy route (routes/tunnelHttp.ts) sets its own response
// headers on every request — a restrictive sandboxed CSP that intentionally
// allows same-origin framing so the app's own iframe can embed the proxied
// device UI, plus its own cross-site request admission — and does so
// specifically BECAUSE some of the app-wide headers below (CSP
// `frame-ancestors 'none'`, X-Frame-Options: DENY, credentialed CORS) are
// wrong for that one route: applied on top, they silently won the merge over
// the route's own response and broke iframe embedding entirely (the route's
// sandbox CSP never reached the browser). Skip only the conflicting header
// output for that path prefix; every other route keeps it unchanged. Tunnel
// hosts (host mode) are exempted the same way via `exceptTunnelSurface` /
// `skipHeadersWhen`.
//
// `securityMiddleware()` also enforces FORCE_HTTPS redirect and
// canonical-Host rejection, which have nothing to do with the CSP conflict
// above and must keep running for this prefix too — so it is exempted via
// its own `skipHeadersPathPrefix` option (headers only), not via
// `exceptTunnelHttp`, which would drop that transport enforcement as well.
const TUNNEL_HTTP_PATH_PREFIX = '/api/v1/tunnel-http/';
const exceptTunnelHttp = (mw: MiddlewareHandler) => exceptPathPrefix(TUNNEL_HTTP_PATH_PREFIX, exceptTunnelSurface(mw));

const SECURE_HEADERS_OPTIONS = {
  // Override defaults to match Breeze security policy:
  // - HSTS: 1 year (secureHeaders default is 180 days / 15552000s)
  strictTransportSecurity: 'max-age=31536000; includeSubDomains; preload',
  // - X-Frame-Options: DENY (default is SAMEORIGIN)
  xFrameOptions: 'DENY',
  // - Referrer-Policy: strict-origin-when-cross-origin (default is no-referrer)
  referrerPolicy: 'strict-origin-when-cross-origin',
} as const;

// Trust Center W3b: the public badge and the attestation/JWKS paths get the same headers except
// `Cross-Origin-Resource-Policy: cross-origin` (middleware/trustCrossOrigin.ts), so other origins can load them.
// It must be chosen here, not in the handlers: secureHeaders writes its headers after next() and would
// overwrite a handler's CORP.
// #10192/#10290: the PDF routes the portal iframes (middleware/sameOriginFrame.ts) get
// X-Frame-Options: SAMEORIGIN here and CSP `frame-ancestors 'self'` from securityMiddleware below — chosen by
// path for the same reason. Every other route keeps DENY / 'none'.
app.use(
  '*',
  exceptTunnelHttp(
    routeReferrerPolicyWins(
      bySameOriginFramePath(
        byTrustCrossOriginPath(
          secureHeaders({ ...SECURE_HEADERS_OPTIONS }),
          secureHeaders({ ...SECURE_HEADERS_OPTIONS, crossOriginResourcePolicy: 'cross-origin' }),
        ),
        secureHeaders({ ...SECURE_HEADERS_OPTIONS, xFrameOptions: 'SAMEORIGIN' }),
      )
    )
  )
);
app.use('*', securityMiddleware({ skipHeadersPathPrefix: TUNNEL_HTTP_PATH_PREFIX, skipHeadersWhen: isTunnelSurface, sameOriginFrameWhen: isSameOriginFramePath }));
app.use(
  '*',
  createGlobalBodyLimitMiddleware({
    capture: (message, tags) =>
      captureMessage(message, { eventCode: 'body_limit_rejected', tags }),
  })
);
app.use('*', globalRateLimit());
// Tunnel hosts end here: the body limit (fixed policy on tunnel surfaces, not
// path-keyed), rate limit (tunnel bucket, no path skips), metrics and logging ran; no app route, auth, prettyJSON or CORS is reachable on a tunnel host.
app.use('*', tunnelHostDispatch(tunnelHostRoutes));
app.use('*', prettyJSON());
app.use(
  '*',
  exceptTunnelHttp(
    // Origin resolver + header lists live in services/corsPolicy.ts (B-W03 #6157).
    cors(CORS_MIDDLEWARE_OPTIONS)
  )
);

const startedAt = Date.now();

// Health check — basic liveness with version and uptime.
// Consumed by Caddy/k8s probes and monitoring. (The agent install.sh pre-flight
// used to grep this for "status":"ok"; it now probes /api/v1/agent-versions
// instead — see routes/agents/download.ts #1470 — so this payload is no longer
// coupled to the installer.)
app.get('/health', (c) => {
  // binariesVersion differs from version only on a server-only release image
  // (see services/binarySource.ts getPairedBinariesVersion).
  return c.json(buildHealthPayload(startedAt));
});

// Kubernetes liveness probe — minimal 200 OK
app.get('/health/live', (c) => {
  return c.json({ status: 'ok' });
});

// The probe of a proxy with several API upstreams (#14533): process-local. 503
// until boot is complete and once shutdown has begun; nothing else. See
// routes/servingProbe.ts and docs/operations/health-probes.md.
const currentServingState = (): ServingState => ({
  shuttingDown: shutdownInProgress,
  bootComplete: servingBootComplete,
  draining: getApiProcessDrain()?.isDraining() ?? false,
});
app.get('/health/serving', servingProbe(currentServingState));

// #14262 (W5c): the operator drain of this process, only with API slots
// configured; with one process nothing is installed or mounted (main).
// routes/apiProcessDrain.ts and services/apiProcessDrain.ts.
mountApiProcessDrain(app, {
  slots: breezeApiSlots(),
  slot: breezeInstanceSlot(),
  instanceId: INSTANCE_ID,
  sockets: listDrainableAgentSockets,
  holdsRemoteSessions,
  // The other slots run the same configuration (deploy/docker-compose.multi-api.yml).
  wsRatePerSec: resolveAdmissionConfig(process.env).config.wsRatePerSec,
  pendingTeardown: pendingAgentStops,
  token: () => process.env.BREEZE_API_DRAIN_TOKEN,
  // Published to the live-instance registry, so a drain can see who else serves.
  servingStatus: () => servingStatus(currentServingState()),
  // Published with an expiry, so the other processes' drains hold while this one sheds (#14773).
  // The level it refuses at: 0 in observe and off modes, which refuse nothing.
  admissionLevel: currentRefusingLevel,
});

/**
 * #14262: tell the live-instance registry this process's serving status now
 * rather than at the next refresh. A no-op with no API slots configured.
 */
function publishServingStateSoon(when: string): void {
  void publishServingState().catch((err: unknown) => {
    console.warn(`[instanceRegistry] publishing the serving status (${when}) failed; the next refresh publishes it:`, err instanceof Error ? err.message : err);
  });
}

// Both readiness paths are aliases of the same bounded, cached evaluator.
// `/health` and `/health/live` above remain process-liveness probes.
const readinessHandler = createReadinessHandler({
  evaluator: readiness,
  onEvaluationError: (error, c) => {
    console.error('[ready] Readiness evaluation failed:', error);
    captureException(error instanceof Error ? error : new Error(String(error)), c);
  },
});
app.get('/ready', readinessHandler);
app.get('/health/ready', readinessHandler);

// Metrics endpoint (for Prometheus scraping at /metrics)
app.route('/metrics', metricsRoutes);

// Short link routes (enrollment short URLs at /s/<code>)
app.route('/s', publicShortLinkRoutes);

// MCP bootstrap invite landing routes (flag-gated). Mount conditional on
// IS_HOSTED so the routes only attach when the feature is on.
// The module is statically imported above — tsup bundles it either way and
// dynamic import broke both CJS production (top-level await) and ESM dev
// (require()). The flag still gates whether the routes actually exist.
// Note: mountActivationRoutes was removed in Phase 4 (activation flow deleted).
if (process.env.IS_HOSTED === 'true') {
  mountInviteLandingRoutes(app);
}

// MCP OAuth routes (flag-gated). Mount conditional on MCP_OAUTH_ENABLED so
// the catch-all only attaches when the feature is on.
if (process.env.MCP_OAUTH_ENABLED === 'true') {
  app.route('/oauth', oauthRoutes);
  app.route('/.well-known', wellKnownRoutes);
  app.route('/api/v1/oauth', oauthInteractionRoutes);
  app.route('/api/v1/settings/connected-apps', connectedAppsRoutes);
}

// API routes
const api = new Hono();

// #13656 W3a2. Outermost on the API: it looks an agent's owner up after the
// route's DB transaction has ended. A pass-through with BREEZE_API_SLOTS unset.
api.use('*', apiSlotRouting());

// Blocklist: routes that should NOT get fallback audit events.
// Everything else under /api/v1/ with a mutating method WILL be audited.
const FALLBACK_AUDIT_EXCLUDE_PREFIXES = [
  '/docs',          // read-only OpenAPI docs
  '/search',        // read-only search
  '/metrics',       // read-only Prometheus metrics
  '/agent-ws',      // WebSocket upgrade (not HTTP mutations)
  '/desktop-ws',    // WebSocket upgrade
  '/dev',           // local dev-only push routes
  '/time-entries',  // explicit per-entry audit ownership in route handlers
];

const FALLBACK_AUDIT_EXCLUDE_PATHS: RegExp[] = [
  // Transport-layer ticket mint for the event-stream WebSocket, polled routinely
  // by the web app. Not a user action — nobody is accountable for it, and it
  // does not belong in a compliance trail. See issue #3991.
  /^\/api\/v1\/events\/ws-ticket$/,
  // Read-only, sent as POST for their body: the Software Inventory page reads the
  // summary on every load, the removal dialog the preview on every open (#14796).
  /^\/api\/v1\/software-inventory\/removals\/summary$/,
  /^\/api\/v1\/software-inventory\/remove\/preview$/,
  // Read-only, sent as POST for their body: the device list's page, its counts, and
  // the rows a bulk action would take. `/devices/query/export` is audited: it takes
  // data out.
  /^\/api\/v1\/devices\/query$/,
  /^\/api\/v1\/devices\/query\/counts$/,
  /^\/api\/v1\/devices\/query\/targets$/,
  // Read-only previews and dry runs of an action whose own route is audited.
  /^\/api\/v1\/patches\/install\/preview$/,
  /^\/api\/v1\/ticket-routing-rules\/test$/,
  /^\/api\/v1\/security\/sweeps\/preview$/,
  /^\/api\/v1\/reports\/series\/recipients\/preview$/,
  /^\/api\/v1\/devices\/custom-fields\/import\/preview$/,
  /^\/api\/v1\/custom-fields\/import\/preview$/,
  // Agent telemetry endpoints are high-volume and many already emit explicit audit events.
  /^\/api\/v1\/agents\/[^/]+\/heartbeat$/,
  /^\/api\/v1\/agents\/[^/]+\/security\/status$/,
  /^\/api\/v1\/agents\/[^/]+\/eventlogs$/,
  /^\/api\/v1\/agents\/[^/]+\/logs$/,
  /^\/api\/v1\/agents\/[^/]+\/patches$/,
  /^\/api\/v1\/agents\/[^/]+\/commands\/[^/]+\/result$/,
  /^\/api\/v1\/agents\/[^/]+\/hardware$/,
  /^\/api\/v1\/agents\/[^/]+\/software$/,
  /^\/api\/v1\/agents\/[^/]+\/disks$/,
  /^\/api\/v1\/agents\/[^/]+\/network$/,
  /^\/api\/v1\/agents\/[^/]+\/changes$/,
  /^\/api\/v1\/agents\/[^/]+\/connections$/,
  /^\/api\/v1\/agents\/[^/]+\/reliability$/,
  /^\/api\/v1\/agents\/[^/]+\/registry-state$/,
  /^\/api\/v1\/agents\/[^/]+\/config-state$/,
  /^\/api\/v1\/agents\/[^/]+\/browser-inventory$/,
  /^\/api\/v1\/security\/recommendations\/[^/]+\/(complete|dismiss)$/,
  /^\/api\/v1\/system-tools\/devices\/[^/]+\/processes\/[^/]+\/kill$/,
  /^\/api\/v1\/system-tools\/devices\/[^/]+\/registry\/value$/,
  /^\/api\/v1\/system-tools\/devices\/[^/]+\/registry\/key$/,
  /^\/api\/v1\/system-tools\/devices\/[^/]+\/files\/upload$/,
  // AI chat streaming is high-volume — exclude from fallback audit
  /^\/api\/v1\/helper\/chat\/sessions\/[^/]+\/messages$/,
  // Script builder AI streaming — already audited by route handler
  /^\/api\/v1\/ai\/script-builder\/sessions\/[^/]+\/messages$/,
];

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method);
}

function sanitizeActionSegment(segment: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) {
    return ':id';
  }
  if (/^[0-9]+$/.test(segment)) {
    return ':n';
  }
  if (segment.length > 24 && /^[0-9a-z-]+$/i.test(segment)) {
    return ':id';
  }
  return segment;
}

function buildFallbackAction(method: string, apiPath: string): string {
  const cleaned = apiPath.replace(/^\/api\/v1\//, '/');
  const segments = cleaned
    .split('/')
    .filter(Boolean)
    .map(sanitizeActionSegment)
    .slice(0, 4);

  const action = `api.${method.toLowerCase()}.${segments.join('.') || 'unknown'}`;
  return action.length > 100 ? action.slice(0, 100) : action;
}

function getResourceTypeFromPath(apiPath: string): string {
  const cleaned = apiPath.replace(/^\/api\/v1\//, '/');
  const first = cleaned.split('/').filter(Boolean)[0];
  return (first ?? 'system').slice(0, 50);
}

function fallbackAuditEligible(path: string): boolean {
  if (FALLBACK_AUDIT_EXCLUDE_PATHS.some((pattern) => pattern.test(path))) {
    return false;
  }
  if (FALLBACK_AUDIT_EXCLUDE_PREFIXES.some((pfx) => {
    const full = `/api/v1${pfx}`;
    return path === full || path.startsWith(`${full}/`);
  })) {
    return false;
  }
  return path.startsWith('/api/v1/');
}

// Generic partner status guard — blocks non-active partners.
// IMPORTANT: every branch MUST `return` the next()/partnerGuard() promise so
// any Response (403 PARTNER_INACTIVE, 403 PARTNER_NOT_FOUND, 503 PARTNER_LOOKUP_UNAVAILABLE)
// propagates back through Hono's compose chain. Discarding the return causes
// Hono to throw "Context is not finalized" and the request collapses to 500.
api.use('*', partnerGuardWithExemptions);

api.use('*', async (c, next) => {
  const auditWritten = await runWithAuditRequestTracking(next);
  if (auditWritten) return;

  const method = c.req.method.toUpperCase();
  if (!isMutatingMethod(method)) {
    return;
  }

  const path = c.req.path;
  if (!fallbackAuditEligible(path)) {
    return;
  }

  if (c.res.status === 404) {
    return;
  }

  const auth = c.get('auth') as {
    user?: { id?: string; email?: string };
    orgId?: string | null;
    scope?: string;
    partnerId?: string | null;
  } | undefined;

  // A write that names no org the caller can reach — partner-level config
  // (catalog, price books, templates, integrations) or a body-targeted route —
  // is still recorded when a signed-in user made it: as a partner-level row
  // (org_id NULL) rather than under a guessed org. Partner-scope callers are
  // attributed to their own partner. Unattributable requests (no user) are
  // still skipped.
  const orgId = await resolveFallbackOrgId(c, path);
  if (!orgId && !auth?.user?.id) {
    return;
  }
  const partnerId = !orgId && auth?.scope === 'partner' && auth.partnerId ? auth.partnerId : undefined;

  const status = c.res.status;

  let result: 'success' | 'denied' | 'failure';
  if (status >= 200 && status < 400) {
    result = 'success';
  } else if (status === 401 || status === 403) {
    result = 'denied';
  } else {
    result = 'failure';
  }

  let actorType: 'user' | 'agent' | 'system';
  if (auth?.user?.id) {
    actorType = 'user';
  } else if (path.startsWith('/api/v1/agents/')) {
    actorType = 'agent';
  } else {
    actorType = 'system';
  }

  writeAuditEvent(c, {
    orgId: orgId ?? null,
    actorType,
    actorId: auth?.user?.id ?? undefined,
    actorEmail: auth?.user?.email,
    action: buildFallbackAction(method, path),
    resourceType: getResourceTypeFromPath(path),
    details: { path, method, statusCode: status, fallback: true, ...(partnerId ? { partnerId } : {}) },
    result
  });
});

api.route('/auth', authRoutes);
api.route('/config', configRoutes);
// Public trust pages (Trust Center W1, no auth). Mounted before every root-mounted
// router so no `.use('*')` auth middleware can run ahead of these unauthenticated
// GETs. /trust/card/* is skip-listed from the global limiter (portal SSR shares one
// IP) and is DB-free on a serving-set miss; /trust/public/* has its own isolated
// 'trustpublic' bucket. Unrelated to /partner/trust (partnerTrustRoutes).
registerGlobalRateLimitSkipPrefix('/api/v1/trust/card/');
// Signed attestation + JWKS (Trust Center W3b): public like the W1 block above and mounted ahead of it for the same
// reason; its own 'trustattest' bucket; CORP cross-origin comes from byTrustCrossOriginPath above.
api.route('/trust/attestation', trustPageAttestationRoutes);
// Gated-document access flow (Trust Center W2, no auth): before /trust so its paths are never read as slugs.
api.route('/trust/access', trustAccessPublicRoutes);
api.route('/trust', trustPagePublicRoutes);
// Portal Entra SCIM provisioning (W9 #11386): public, authenticated by an org's
// SCIM bearer token inside the router (uniform 401). partnerGuard skips the path;
// the global limiter meters it in its own 'scim' bucket.
api.route('/scim/portal/v2', portalScimRoutes);
// Public, token-gated agreement signing (#9075 W2b, no auth). Mounted with the
// other public surfaces, before every root-mounted router and before the
// auth-gated /contracts router, so no `.use('*')` auth middleware can run ahead
// of it (mirrors /quotes/public). The signed request token is the only
// authorisation; its own isolated 'agreementpublic' rate bucket.
api.route('/agreements/public', agreementsPublicRoutes);
api.route('/', externalServicesRoutes);
api.route('/agents', agentRoutes);
api.route('/devices', deviceRoutes);
api.route('/time-status', timeStatusRoutes);
api.route('/pam', pamRoutes);
api.route('/scripts', scriptRoutes);
api.route('/script-library', scriptLibraryRoutes);
api.route('/automations/webhooks', automationWebhookRoutes);
api.route('/automations', automationRoutes);
api.route('/alerts', alertRoutes);
// #5289 — monitor DEFINITIONS (the authored object the alert rules above get
// compiled from). Deliberately NOT '/monitors': that path is already the
// network-monitor API (routes/monitors.ts).
api.route('/monitor-definitions', monitorDefinitionRoutes);
api.route('/alert-templates', alertTemplateRoutes);
// M365 mailbox OAuth + connection routes. Mounted as its OWN top-level router
// (NOT under ticketsRoutes) and BEFORE /tickets so its literal /tickets/mailbox/*
// paths win over ticketsRoutes' generic /:id matchers, and — critically — so the
// unauthenticated /tickets/mailbox/callback escapes ticketsRoutes' .use('*',
// authMiddleware) gate (the Microsoft admin-consent redirect carries no Bearer
// token). The callback authenticates via signed state + binding cookie instead.
api.route('/tickets/mailbox', mailboxRoutes);
// Customer work approval staff routes (#4617 W03): absolute paths spanning
// /tickets/:id/approval-*, /ticket-approval-requests/:id/* and
// /time-entries/:id/write-off-held, each with its own authMiddleware. Mounted
// BEFORE the /tickets and /time-entries hubs so these paths are matched here
// first and never fall through those hubs' .use('*') chains.
api.route('/', ticketApprovalRoutes);
api.route('/tickets', ticketsRoutes);
// Caller verification (#6354 W01): mounted at the root because its paths
// span /orgs/:orgId/…, /partner/… and /orgs/:orgId/tickets/:ticketId/…; the
// router gates itself (404 while CALLER_VERIFICATION_ENABLED !== 'true').
api.route('/', callerVerificationRoutes);
// Endpoint messaging (#8741 W1): technician -> end-user message fan-out.
api.route('/endpoint-messages', endpointMessageRoutes);
api.route('/catalog', catalogRoutes);
// Public, token-gated invoice view-and-pay (no auth) — MUST precede the
// auth-gated /invoices router so the unauthenticated /invoices/public/* sub-path
// isn't swallowed by invoiceRoutes' auth middleware (mirrors /quotes/public).
api.route('/invoices/public', invoicesPublicRoutes);
mountAutopayChargingRoutes(api);
api.route('/invoices', invoiceRoutes);
// Public, token-gated quote acceptance (no auth) — MUST precede the auth-gated
// /quotes router so the unauthenticated /quotes/public/* sub-path isn't swallowed
// by quoteRoutes' authMiddleware (which it applies internally). partnerGuard
// (the only global api.use) returns next() when there's no Authorization header,
// so this surface stays unauthenticated.
api.route('/quotes/public', quotesPublicRoutes);
api.route('/quotes', quoteRoutes);
api.route('/partner/stripe-connect', stripeConnectRoutes);
api.route('/contracts', contractRoutes);
// Assembly routes nest under the existing /orgs and /tickets namespaces, so they
// mount at the api root: /api/v1/orgs/:orgId/invoices/assemble and
// /api/v1/tickets/:ticketId/invoice. invoiceAssemblyRoutes applies authMiddleware itself.
api.route('/', invoiceAssemblyRoutes);
// Billing settings nest under /partner and /orgs at the api root:
// /api/v1/partner/billing-settings and /api/v1/orgs/:orgId/billing-settings.
// invoiceSettingsRoutes applies authMiddleware itself.
api.route('/', invoiceSettingsRoutes);
api.route('/', billingPaymentSettingsRoutes);
// Customer work approval policy (#4617): /api/v1/ticketing/approval-settings and
// /api/v1/orgs/:orgId/ticketing/approval-settings. Each route leads with authMiddleware.
api.route('/', ticketApprovalSettingsRoutes);
api.route('/time-entries', timeEntriesRoutes);
api.route('/ticket-categories', ticketCategoriesRoutes);
api.route('/billing-profiles', billingProfilesRoutes);
api.route('/ticket-config', ticketConfigRoutes);
api.route('/business-calendars', businessCalendarRoutes);
api.route('/ticket-routing-rules', ticketRoutingRuleRoutes);
api.route('/', ticketResponseTemplateRoutes);
api.route('/', ticketFormRoutes);
api.route('/', serviceCatalogRoutes);
api.route('/', tenantVariableRoutes);
// Self-contained autopay auth must run before the broad org/portal routers.
api.route('/autopay/public', publicAutopayRoutes);
api.route('/portal', portalPaymentMethodRoutes);
api.route('/', autopayRoutes);
api.route('/orgs', orgRoutes);
api.route('/orgs', orgMergeRoutes);
api.route('/orgs', orgArchiveRoutes);
api.route('/orgs', orgSummaryRoutes);
api.route('/orgs', siteSummaryRoutes); // GET /orgs/sites/:id/summary — site record Overview counts (#14514 W08)
api.route('/orgs', siteAppliedPoliciesRoutes); // GET /orgs/sites/:id/applied-policies: the policies that reach a site from above (#14513)
api.route('/orgs', orgAccountReadinessRoutes); // GET /orgs/account-readiness — Organizations board bulk read (#5721 W01)
api.route('/orgs', serviceDeliverableRoutes); // /orgs/:orgId/deliverables/* (#5573 W01)
api.route('/deliverable-templates', deliverableTemplateRoutes); // (#5573 W05)
api.route('/ticket-checklist-templates', ticketChecklistTemplateRoutes); // (#5783 W02)
api.route('/orgs', orgDocumentRoutes); // /orgs/:orgId/documents/* (#5573 W03)
api.route('/orgs', trustPageRoutes); // /orgs/:orgId/trust-page/* (Trust Center W1)
api.route('/orgs', trustPageDeclarationRoutes); // /orgs/:orgId/trust-page/declarations/* (Trust Center W2, W02b)
api.route('/orgs', trustPageContentRoutes); // /orgs/:orgId/trust-page/{faq,subprocessors}/* (Trust Center W2, W02f)
api.route('/orgs', trustPageAccessRoutes); // /orgs/:orgId/trust-page/access/* (Trust Center W2, W02d)
api.route('/trust-page-template', trustPageTemplateRoutes); // partner-wide template (Trust Center W2, W02g)
api.route('/orgs', orgKeyDateRoutes);         // /orgs/:orgId/key-dates/* (#5573 W01)
api.route('/orgs', orgUserRoutes);            // /orgs/:orgId/users/* — partner-side org member management (#12683)
api.route('/users', userListPreferenceRoutes); // /users/me/preferences/lists/:listId; before userRoutes
api.route('/users', userDashboardGroupRoutes); // /users/me/preferences/dashboard-groups (#13139); before userRoutes
api.route('/users', userMoveToOrgRoutes);       // POST /users/:id/move-to-org (#12683 D6); before userRoutes
api.route('/users', userRoutes);
api.route('/roles', roleRoutes);
api.route('/permissions', permissionsCatalogRoutes);
api.route('/audit-logs', auditLogRoutes);
api.route('/backup', backupRoutes);
api.route('/edr', edrRoutes); // EDR provider framework (#8164 W01b)
api.route('/connection-health', connectionHealthRoutes);
// Unauthenticated RFC 8058 one-click unsubscribe (signed token; per-IP rate limited in the router).
api.route('/email', emailUnsubscribeRoutes);
api.route('/reports', reportRoutes);
api.route('/incidents', incidentRoutes);
api.route('/search', searchRoutes);
api.route('/logs', logsRoutes);
api.route('/remote/sessions', createTerminalWsRoutes(upgradeWebSocket)); // WebSocket routes first (no auth middleware)
api.route('/desktop-ws', createDesktopWsRoutes(upgradeWebSocket)); // Desktop WebSocket routes (outside /remote to avoid auth middleware)
api.route('/tunnel-ws', createTunnelWsRoutes(upgradeWebSocket)); // Tunnel WebSocket routes (no auth middleware — uses one-time tickets)
api.route('/tunnel-http', tunnelHttpRoutes); // HTTP reverse-proxy (no auth middleware — ticket→scoped-cookie self-auth)
api.route('/events', createEventWsRoutes(upgradeWebSocket)); // Event stream WebSocket (no auth middleware — uses one-time tickets)
api.route('/tunnels', tunnelRoutes);
api.route('/vnc-exchange', vncExchangeRoutes); // No auth — one-time code is the auth
api.route('/vnc-viewer', vncViewerRoutes); // Viewer-token auth (purpose='viewer', scoped to a tunnel sessionId)
api.route('/remote', remoteRoutes);
api.route('/api-keys', apiKeyRoutes);
api.route('/service-principals', servicePrincipalRoutes);
api.route('/partner-service-principals', partnerServicePrincipalRoutes);
// Ticket migration windows (#8313): partner-wide admin grants of import mode.
api.route('/migration-windows', migrationWindowRoutes);
// Ticket import framework (#8313 W4): sources, mappings and import runs.
api.route('/ticket-imports', ticketImportRoutes);
api.route('/partner-api', partnerApiRoutes);
api.route('/enrollment-keys', publicEnrollmentRoutes); // Public download (no auth) — must precede auth-protected routes
api.route('/enrollment-keys', enrollmentKeyRoutes);
api.route('/installer', installerRoutes);
// Public Quick Support — the one-time code is the auth (no bearer token).
// Guarded by ~44 bits of code entropy, a 15-minute TTL, per-IP rate limits
// and a single atomic pending->claimed transition.
api.route('/support', supportPublicRoutes);
// Public caller-verification card (#6354 W03) — the 32-byte SMS/email link
// token is the only credential (no bearer). 404 while CALLER_VERIFICATION_ENABLED
// is off, before any Redis/DB work; per-IP, per-token and miss budgets; one
// hash lookup in a short system context. See routes/callerVerifyPublic.ts.
api.route('/verify', callerVerifyPublicRoutes);
api.route('/sso', ssoRoutes);
// Mounted directly at /partners (not nested under /orgs' /partners/me or the
// legacy singular /partner router) — final URL /api/v1/partners/me/login-branding
// per Task 11's consumed contract (#2183).
api.route('/partners', partnerLoginBrandingRoutes);
// Parked-device holding area: full partner admins list and assign devices
// waiting in their partner's holding org.
api.route('/pre-assignment', preAssignmentRoutes);
api.route('/docs', docsRoutes);
api.route('/access-reviews', accessReviewRoutes);
api.route('/webhooks', webhookRoutes);
// Inbound email webhook — no session auth, HMAC-gated. partnerGuard passes
// through for requests with no Authorization header (calls next() immediately).
api.route('/webhooks/tickets', emailWebhookRoutes);
// Stripe Connect webhook — no session auth, signature-verified. partnerGuard
// passes through (no Authorization header); the route reads the raw body itself
// via c.req.text(), so no body-consuming middleware sits in front of it.
api.route('/webhooks', stripeWebhookRoutes);
// Intuit QuickBooks webhook — no session auth, HMAC-gated with the app-level
// verifier token. partnerGuard skips this exact path (isPartnerGuardExemptPath),
// so even a request carrying a bearer token does no partner read before the
// HMAC check (#7296); the route reads the raw body itself via c.req.text(), so no body-consuming
// middleware may sit in front of it. NOT in SELF_MANAGED_DB_CONTEXT_ROUTES:
// there is no ambient auth transaction to opt out of on an unauthenticated route.
api.route('/webhooks', quickbooksWebhookRoutes);
// Xero webhook (W05) — no session auth, HMAC-gated with XERO_WEBHOOK_KEY.
// partnerGuard skips this exact path (isPartnerGuardExemptPath), so even a
// request carrying a bearer token does no partner read before the HMAC check.
// The route reads the raw body itself via c.req.text(), so no body-consuming
// middleware may sit in front of it. NOT in SELF_MANAGED_DB_CONTEXT_ROUTES:
// there is no ambient auth transaction to opt out of on an unauthenticated route.
api.route('/webhooks', xeroWebhookRoutes);
// Resend delivery webhook for partner sending domains (W06) — no session auth,
// Svix-signature-verified, and inert with a 404 when EMAIL_DOMAINS_WEBHOOK_SECRET
// is unset. partnerGuard passes through (no Authorization header); the route
// reads the raw body itself via c.req.text(), so no body-consuming middleware may
// sit in front of it. NOT in SELF_MANAGED_DB_CONTEXT_ROUTES: there is no ambient
// auth transaction to opt out of on an unauthenticated route.
api.route('/webhooks', resendWebhookRoutes);
// EDR vendor push hints (W03 PR-B, #8167) — no session auth; the per-connection
// secret the vendor echoes in Authorization is verified in the handler.
// partnerGuard skips the exact /webhooks/edr/<uuid> path so that secret is never
// parsed as a JWT; the global body gate caps it at 256 KB and it has its own
// isolated per-IP bucket. NOT under /edr (whose authMiddleware covers `*`) and
// NOT in SELF_MANAGED_DB_CONTEXT_ROUTES: no ambient auth transaction exists here.
api.route('/webhooks', edrWebhookRoutes);
// Flow webhook ingress (Tool Catalog W05, #5220) — public, no session auth: the
// Breeze HMAC signature / X-Breeze-Webhook-Token is verified in
// services/flows/webhook/ingest.ts (uniform 401). partnerGuard skips the exact
// /webhooks/flows/<uuid> path; the global body gate caps it at 262,144 B and it
// has its own isolated per-IP bucket. Mounted at its own prefix, not under the
// authenticated /flows router. NOT in SELF_MANAGED_DB_CONTEXT_ROUTES: no ambient
// auth transaction exists on an unauthenticated route.
api.route('/webhooks/flows', flowWebhookRoutes);
api.route('/policies', policyRoutes);
api.route('/configuration-policies', configPolicyRoutes);
api.route('/psa', psaRoutes);
api.route('/patches', patchRoutes);
api.route('/oem-updates', oemUpdatesFleetRoutes);
api.route('/third-party-catalog', thirdPartyCatalogRoutes);
api.route('/patch-policies', patchPolicyRoutes);
api.route('/update-rings', updateRingRoutes);
// Device-blocked check sits in front of mobile + approvals routes so a
// blocked phone gets a structured 403 from EVERY mobile-app API call,
// not just approval endpoints. The middleware only acts when the
// X-Breeze-Mobile-Device-Id header is present, so non-mobile clients
// (web dashboard, MCP) sail through unchanged.
api.use('/mobile/*', mobileDeviceBlockedMiddleware);
api.route('/mobile', mobileRoutes);
api.route('/mobile/approvals', approvalRoutes);
// Task 8 (tier3-supervised-four-eyes): transport-neutral alias so a web/CLI
// caller doesn't need the `/mobile` prefix to reach the same live-authorized
// pending/decide surface. `/api/v1/mobile/approvals` stays mounted above
// unchanged (mobile app's PREFIX constant, apps/mobile/src/services/approvals.ts).
// Same `approvalRoutes` instance, so its own `authMiddleware` applies
// identically either way — but it sits OUTSIDE `/mobile/*`, so it needs its
// own mobileDeviceBlockedMiddleware registration; otherwise a blocked phone
// could dodge the device-block check entirely by calling this prefix instead
// (same reasoning as the /authenticator and /me/approver-devices mounts
// below).
api.use('/approvals/*', mobileDeviceBlockedMiddleware);
api.route('/approvals', approvalRoutes);
api.route('/action-intents', actionIntentsRoutes);
// /authenticator is where the phone enrols its approver key, so it must be
// behind the same check — a revoked handset registering a signing key is
// exactly the lost-phone case the block is for. It is NOT under /mobile/*,
// so it needs its own mount (#2913). Web/MCP callers sail through: the
// middleware only acts on a device id, which only mobile clients ever carry.
api.use('/authenticator/*', mobileDeviceBlockedMiddleware);
api.route('/authenticator', authenticatorRoutes);
// Same reasoning as /authenticator/*: /me/approver-devices lets a caller
// enumerate and REVOKE the user's approver devices, so a revoked handset
// holding a still-valid token could knock out its owner's second factor.
api.use('/me/approver-devices/*', mobileDeviceBlockedMiddleware);
api.route('/me/approver-devices', approverDevicesRoutes);
api.route('/', lifecycleRoutes);
api.route('/', lifecycleAdminRoutes);
api.route('/analytics', analyticsRoutes);
api.route('/fleet/findings', fleetFindingsRoutes);
api.route('/discovery', discoveryRoutes);
// Second sub-router at the same prefix (ten prefixes here already are). The
// probe lives in its own module so routes/discovery.ts does not grow past 2,247
// lines; no path overlaps, so mount order is immaterial.
api.route('/discovery', discoveryAssetProbeRoutes);
// GET/PUT/DELETE /discovery/assets/:id/placement — physical placement, #8134.
// Another sub-router at the same prefix; no path overlap, so order is immaterial.
api.route('/discovery', discoveryAssetPlacementRoutes);
api.route('/discovery', discoveryAssetCircuitsRoutes);
api.route('/network/baselines', networkBaselineRoutes);
api.route('/network/changes', networkChangeRoutes);
api.route('/portal', portalRoutes);
api.route('/client-ai', clientAiRoutes);
api.route('/office-addin', officeAddinRoutes);
api.route('/plugins', pluginRoutes);
api.route('/maintenance', maintenanceRoutes);
api.route('/security', securityRoutes);
api.route('/cis', cisHardeningRoutes);
api.route('/reliability', reliabilityRoutes);
api.route('/user-risk', userRiskRoutes);
api.route('/snmp', snmpRoutes);
api.route('/monitors', monitorRoutes);
api.route('/monitoring', monitoringRoutes);
// Metric history in its own module (routes/monitoring.ts is already 1,071
// lines). `/assets/:id` cannot shadow `/assets/:id/metrics`.
api.route('/monitoring', monitoringAssetMetricsRoutes);
// Printer supplies fleet and usage reads (#13018).
api.route('/monitoring', monitoringPrintersRoutes);
api.route('/audit-baselines', auditBaselineRoutes);
// #6958 D2: deeper mount first so `/software` never shadows it.
api.route('/software/builtin-packages', softwareBuiltinPackagesRoutes);
// #13183: fleet deployment requests, also mounted before `/software`.
api.route('/software/deployment-requests', softwareDeploymentRequestRoutes);
api.route('/software', softwareRoutes);
api.route('/software-policies', softwarePoliciesRoutes);
// Deeper mount first: isolates the platform-admin sync router from the main
// router's org-scoped `.use('*')` middleware (same-prefix double-mount leaks).
api.route('/vulnerabilities/sync', vulnerabilitySyncRoutes);
api.route('/vulnerabilities', vulnerabilityRoutes);
api.route('/system', systemRoutes);
api.route('/system-tools', systemToolsRoutes);
api.route('/notifications', notificationRoutes);
api.route('/nav', navCountRoutes);
api.route('/groups', groupRoutes);
api.route('/device-groups', groupRoutes);
api.route('/integrations', integrationRoutes);
api.route('/partner/trust', partnerTrustRoutes);
// W04 (#5612): the partner CEILING for the unattended script lane.
api.route('/partner/ai/script-policy', partnerAiScriptPolicyRoutes);
api.route('/partner/ai/data-policy', partnerAiDataPolicyRoutes);
// W03 (partner sending domains). MUST stay above the catch-all `/partner`
// mount below, the same ordering `/partner/trust` relies on — Hono matches in
// registration order, so a later specific mount is never reached.
api.route('/partner/sending-domains', partnerSendingDomainsRoutes);
// Read-only device admission status for Settings → Plan. Also above `/partner`.
api.route('/partner/device-capacity', partnerDeviceCapacityRoutes);
api.route('/partner', partnerRoutes);
api.route('/internal/synthetic', internalSyntheticRoutes);
// #14138: token-gated export of approved patch advisories for the feed publisher workflow.
api.route('/internal/patch-advisories', internalPatchAdvisoryExportRoutes);
api.route('/partner/known-guests', networkKnownGuestsRoutes);
api.route('/tags', tagRoutes);
// Mounted BEFORE customFieldRoutes so `/custom-fields/import*` is matched by
// the importer rather than falling through to the CRUD app's `/:id` handlers
// (#3257 W07). The two apps carry disjoint methods+paths today, so the order is
// belt-and-braces rather than load-bearing.
api.route('/custom-fields', customFieldImportRoutes);
api.route('/custom-fields', customFieldRoutes);
api.route('/filters', filterRoutes);
api.route('/deployments', deploymentRoutes);
api.route('/events', createEventWsTicketRoute()); // Event stream ticket endpoint (requires auth)
api.route('/metrics', metricsRoutes);
api.route('/agent-ws', createAgentWsRoutes(upgradeWebSocket));
api.route('/agent-versions', agentVersionRoutes);
api.route('/viewers', viewerRoutes);
// AI model registry (W04 #7602) — before the broad '/ai' mounts (Hono matches in order).
api.route('/ai/models', aiModelsRoutes);
// BEFORE /ai/agents: aiAgentsRoutes owns /:id, which would otherwise capture
// '/schedules' as an agent id (#4189).
api.route('/ai/agents/schedules', aiAgentSchedulesRoutes);
// Wisp trust report (#12956 W02): BEFORE /ai/agents for the same reason —
// aiAgentsRoutes' /:id would otherwise take 'wisp-trust' as an agent id.
api.route('/ai/agents/wisp-trust', aiAgentWispTrustRoutes);
api.route('/ai/agents', aiAgentsRoutes);
// Fleet Designer (W01, #5651) — trigger/list/detail for `designer`-kind runs.
// Distinct path prefix from '/ai/agents', so registration order relative to
// it doesn't matter the way '/ai/agents/schedules' does.
api.route('/ai/fleet-design', fleetDesignRoutes);
// AI patch agent W01 (#5747): "Run now" for a patch plan. Same reasoning as
// the line above — its own prefix, so registration order is irrelevant.
api.route('/ai/patch-plan', patchPlanRoutes);
// Read-only Operator task surface (W07 of #5205, P3-1e) — a separate route
// module from the already-large aiAgentsRoutes per spec §12.
api.route('/ai/operator', aiOperatorTasksRoutes);
// Wisp W03 (#9909): memory page routes. MUST stay above '/wisp': wispRoutes'
// use('*') gates (partner scope only) match /wisp/memory/* too, and Hono runs
// matching handlers in registration order. Registered first, a matched memory
// handler answers before those gates are reached (pinned in
// routes/wisp/memory.test.ts). Its own gates: auth → wispEnabled() → ai_sessions:use.
api.route('/wisp/memory', wispMemoryRoutes);
// Wisp W02 (#9908): delegation grants. Every route 404s while
// BREEZE_WISP_ENABLED is off (checked per request inside wispRoutes).
api.route('/wisp', wispRoutes);
// W03 (#5612): more specific than '/ai', so it must be registered first — same
// reason '/ai/agents/schedules' sits above '/ai/agents'. Hono matches in
// registration order.
api.route('/ai/script-proposals', aiScriptProposalRoutes);
// W04 (#5612): GET/PUT /ai/script-policy + POST /ai/script-lane/reset —
// registered ahead of '/ai' so the literal paths never fall into a sibling
// param route.
api.route('/ai', aiScriptPolicyRoutes);
api.route('/ai', aiDataPolicyRoutes);
// BEFORE /ai: aiRoutes owns broad paths. There is no /ai/agents mount here —
// the per-run artifact LIST lives inside aiAgentsRoutes itself (see
// routes/aiAgents.ts, above its /runs/:runId), so no second router shares
// that prefix.
api.route('/ai/artifacts', aiArtifactRoutes);
api.route('/ai', aiRoutes);
api.route('/ai/script-builder', scriptAiRoutes);
api.route('/mcp', mcpServerRoutes);
api.route('/dev', devPushRoutes);
api.route('/helper', helperRoutes);
api.route('/playbooks', playbookRoutes);
api.route('/remediation-suggestions', remediationSuggestionRoutes);
api.route('/fix-memory', fixMemoryRoutes);
api.route('/changes', changesRoutes);
api.route('/dns-security', dnsSecurityRoutes);
api.route('/s1', sentinelOneRoutes);
api.route('/huntress', huntressRoutes);
api.route('/cipp', cippRoutes);
api.route('/documentation', documentationRoutes);
api.route('/pax8', pax8Routes);
api.route('/pax8', pax8OrderRoutes);
api.route('/unifi', unifiRoutes);
api.route('/accounting', accountingRoutes);
// Removal routes first: softwareInventoryRoutes has `/:name/...` routes and
// wildcard middleware that would otherwise run on these paths (#8959).
api.route('/software-inventory', softwareInventoryRemovalRoutes);
api.route('/software-inventory', softwareInventoryRoutes);
api.route('/sensitive-data', sensitiveDataRoutes);
api.route('/peripherals', peripheralControlRoutes);
api.route('/', m365CallbackRoute); // Public callback (no auth) — must precede c2c group
api.route('/c2c', c2cRoutes);
api.route('/google', googleRoutes);
api.route('/m365', m365ConsentCallbackRoutes); // Public two-phase consent callback; mount before authenticated M365 routes
api.route('/m365', m365ActionsConsentCallbackRoutes); // Public actions-profile callback (/m365/actions-consent/callback); distinct path, same base, no collision
api.route('/m365', m365CustomerGraphReadRoutes);
api.route('/m365/customer-graph-actions', m365CustomerGraphActionsRoutes);
api.route('/m365', m365Routes);
api.route('/onedrive', onedriveRoutes);
api.route('/dr', drRoutes);
// Runtime-extension operations. Mounted BEFORE `/admin` on purpose: it carries
// its own platformAdminMiddleware, and registering the more specific path first
// means adminRoutes' `use('*')` gate never also fires for these requests (which
// would authenticate and audit-log the same request twice).
api.route('/admin/extensions', extensionsAdminRoutes);
api.route('/admin', adminRoutes);
api.route('/admin', accountDeletionAdminRoutes);
// Authenticated (any user) runtime-extension web registry + digest-addressed
// asset serving. Distinct from `/admin/extensions` above (platform-admin
// operations) — this is the tenant-facing surface a browser reads.
api.route('/extensions', extensionsWebRoutes);
// Tool Catalog W1 (#5215 / #5216) — BYO MCP tool sources. 404s whole-router
// when TOOL_SOURCES_ENABLED is off (routes/toolSources.ts's first `use('*')`).
api.route('/tool-sources', toolSourcesRoutes);
// Tool Catalog W03 (#5218) — read-only flows. 404s whole-router when
// FLOWS_ENABLED is off (routes/flows.ts's first `use('*')`).
api.route('/flows', flowsRoutes);
api.route('/topology', topologyRoutes);
api.route('/circuits', circuitRoutes);

// One system-scoped state store, shared by the per-request enabled gate and the
// built-in extension loader. The gate checks installed_extensions.enabled on
// EVERY dispatched extension request (no cache) so an admin disabling an
// extension takes effect fleet-wide on the next request. Agent requests read the
// flag inside agent auth's device lookup transaction instead (#13615).
const extensionStateStore = createExtensionStateStore();
mountExtensionGatewayWithEnabledGate(app, extensionContributionRegistry, extensionStateStore);

app.route('/api/v1', api);

// 404 handler (requireFeature answers with the same response for a hidden feature)
app.notFound(notFoundResponse);

// Error handler
app.onError((err, c) => {
  // Handle HTTPException properly (e.g., 401, 403, etc.)
  if (err instanceof HTTPException) {
    return httpExceptionResponse(err, c);
  }

  // W08 (#8147): a pool-acquire timeout (#8229/#8243) or an RLS prologue
  // timeout means the caller's work never ran — answer 503 + Retry-After so
  // agents make one attempt per cycle instead of four, and keep saturation out
  // of Sentry (see middleware/dbSaturationResponse.ts).
  const saturated = dbSaturationResponse(err, c);
  if (saturated) return saturated;

  // A statement in a request transaction ran past DB_REQUEST_STATEMENT_TIMEOUT_MS
  // and Postgres cancelled it: answer 503 DB_STATEMENT_TIMEOUT instead of a
  // bare 500, and keep it out of Sentry (see middleware/dbStatementTimeoutResponse.ts).
  const statementTimedOut = dbStatementTimeoutResponse(err, c);
  if (statementTimedOut) return statementTimedOut;

  // A filter value its column cannot read (#14387): 400 naming the field, on
  // every route that evaluates a stored or sent rule (see the middleware).
  const unreadableFilterValue = filterValueErrorResponse(err, c);
  if (unreadableFilterValue) return unreadableFilterValue;

  // #3022 — say out loud what a CONNECT_TIMEOUT actually means before the raw
  // error is logged. The driver's own message is `write CONNECT_TIMEOUT
  // <host>:<port>`, which reads as a database or network fault and sent the
  // original investigation after both; the loop being blocked produces a
  // byte-identical error. Console-side only (the Sentry tags are set in
  // captureException) so the explanation is present even when Sentry is
  // disabled, which is the self-hosted default.
  //
  // Must be the never-throwing variant: this runs INSIDE onError and ahead of
  // captureException, so a throw here would cost the request its JSON 500 and
  // stop the original error from ever being reported.
  const connectTimeout = safeDiagnoseConnectTimeout(err);
  if (connectTimeout) {
    console.error(connectTimeout.message);
  }

  // Route unhandled errors to Sentry. Per-route `captureException(err, c)`
  // calls only cover routes with explicit try/catch — anything that throws
  // and falls through to onError was previously invisible to Sentry.
  console.error('Error:', err);
  captureException(err, c);
  return c.json(
    {
      error: 'Internal Server Error',
      message: process.env.NODE_ENV === 'development' ? err.message : undefined
    },
    500
  );
});

const port = parseInt(process.env.API_PORT || '3001', 10);

// Initialize background workers (only if Redis is available)
const workerStatus: Record<string, boolean> = {};
let server: ReturnType<typeof serve> | null = null;
let shutdownInProgress = false;
/**
 * #14533: boot has finished initializeWorkers(), whether or not the relay
 * consumer started there. The server listens before that, so until then
 * /health/serving answers 503 `starting`.
 */
let servingBootComplete = false;
let auditRetryInterval: NodeJS.Timeout | null = null;
let policyPredicatePass: PolicyPredicatePassHandle | null = null;

async function initializeWorkers(): Promise<void> {
  const redisAvailable = startupChecks.redisOk && isRedisAvailable();
  declareExpectedConsumers({
    role: breezeRole(),
    redisAvailable,
    abuseSignalsEnabled: abuseSignalsEnabled(),
    partnerTrustEnabled: partnerTrustMode() !== 'off',
    auditChainVerifyEnabled: auditChainVerifyEnabled(),
    eventDispatchEnabled: eventDispatchMode() !== 'off',
    aiAgentsEnabled: AI_AGENTS_ENABLED,
    sendingDomainsConfigured: isPartnerLaneConfigured(),
    registry: workerReadinessRegistry,
  });

  // #5381: the runner and the sweep scheduler log "initialized" whether or
  // not the kill switch is set, which reads as "the subsystem is up" when it
  // is in fact inert. One unambiguous line per process, next to the readiness
  // declaration that already knows the flag. Imported from `subsystemState`
  // (env-only) rather than `skipVisibility` (which pulls in Redis) — see that
  // module's header for why a boot module's import graph has to stay thin.
  logAiAgentsSubsystemState('api', AI_AGENTS_ENABLED);

  if (!redisAvailable) {
    console.warn('[WARN] Redis not available - background workers disabled');
    workerInitPhase = 'skipped-no-redis';
    readiness.invalidate();
    // #7105: the few entries that need only Postgres (the stale command
    // reaper) keep running on their Redis-less fallback. Readiness is
    // unchanged — this process still consumes no queues.
    await startRedisIndependentWorkers(breezeRole(), {
      onResult: (name, ok, error) => {
        if (ok) return;
        console.error(`[CRITICAL] Failed to start ${name} without Redis:`, error);
        captureException(error instanceof Error ? error : new Error(String(error)));
      },
    });
    // #4134: no relay consumer starts, so give up the shard claimed before
    // serving; producers then answer `offline` instead of enqueuing unread.
    await releaseAgentCommandRelayClaim();
    return;
  }

  // wave 3.5d-b (#4086): the 104-entry static array used to live here. It is
  // now the declarative, lazily-loaded `WORKER_REGISTRY` (services/workerRegistry.ts),
  // filtered by role. `startRegisteredWorkers` preserves today's
  // `Promise.allSettled` semantics — one entry's failure never blocks
  // another's, and every outcome (success or failure) is reported here via
  // `onResult`, exactly like the old inline try/catch per entry.
  await startRegisteredWorkers(breezeRole(), {
    onResult: (name, ok, error) => {
      workerStatus[name] = ok;
      if (!ok) {
        console.error(`[CRITICAL] Failed to initialize ${name}:`, error);
        // A failed worker now pins /ready to not-ready for the process
        // lifetime (previously the boot race often hid it), so the reason has
        // to reach Sentry — a stdout line can't explain a permanent 503.
        captureException(
          error instanceof Error ? error : new Error(String(error))
        );
        // Track C: every queue consumer this entry owns is now permanently
        // failed for readiness (what the deleted declared-worker-group helper did before
        // the registry became the initializer seam). AFTER captureException:
        // this loop throws on an undeclared name and allSettled would swallow it.
        for (const consumer of consumersForInitializer(name)) {
          workerReadinessRegistry.recordInitializationFailure(consumer, error);
        }
      }
    },
  });

  const failed = Object.entries(workerStatus).filter(([, ok]) => !ok).map(([n]) => n);
  workerInitPhase = 'started';
  // Drop any snapshot taken during the boot race so the next probe sees the
  // real outcome immediately instead of waiting out the TTL.
  readiness.invalidate();

  // Phase 2 (#4085): the event-dispatch worker (router + delivery) starts
  // only AFTER every worker above has settled. registerAllEventSubscribers()
  // already ran synchronously in bootstrap() before initializeWorkers() was
  // even called — this ordering (sync registry -> allSettled inits -> dispatch
  // worker) is what guarantees the dispatch worker never sees a
  // partially-installed subscriber registry (codex Q3 hole #2). Still inside
  // this function, so it inherits the same redis-availability guard at the
  // top that gates the worker array above.
  //
  // wave 3.5d-b (#4086): under an `api`-role process the event-dispatch
  // CONSUMER moves to the worker container (it's a `global`-placement family
  // that `src/worker.ts` starts instead) — gated here so `api` never runs it
  // twice. Under `all` this runs exactly as today (zero behavior change).
  if (breezeRole() !== 'api') {
    try {
      await initializeEventDispatchWorker();
      workerStatus['eventDispatch'] = true;
    } catch (error) {
      workerStatus['eventDispatch'] = false;
      console.error('[CRITICAL] Failed to initialize eventDispatch:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      for (const consumer of consumersForInitializer('eventDispatch')) {
        workerReadinessRegistry.recordInitializationFailure(consumer, error);
      }
    }
  }

  // Wave 3.5b (#4084): the relay CONSUMER only runs on a process that may own
  // agent sockets. In today's BREEZE_ROLE=all topology this is every process
  // (zero behavior change — dispatchCommandToAgent's local-first branch means
  // the relay path is unreachable for an online agent); the 3.5d split
  // (#4086) is what makes a worker-role process actually skip this.
  if (breezeRole() !== 'worker') {
    try {
      await initializeAgentCommandRelayWorker();
      workerStatus['agentCommandRelay'] = true;
    } catch (error) {
      workerStatus['agentCommandRelay'] = false;
      console.error('[CRITICAL] Failed to initialize agentCommandRelay:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      for (const consumer of consumersForInitializer('agentCommandRelay')) {
        workerReadinessRegistry.recordInitializationFailure(consumer, error);
      }
    }
  }
  readiness.invalidate();

  if (failed.length === 0) {
    console.log('All background workers initialized');
  } else {
    console.error(`[WARN] ${failed.length} worker(s) failed to initialize: ${failed.join(', ')}`);
  }
}

async function checkDatabaseConnectivity(): Promise<boolean> {
  try {
    await runWithSystemDbAccess(async () => {
      await db.execute(sql`select 1`);
    });
    return true;
  } catch (error) {
    console.error('[startup] Database connectivity check failed:', error);
    return false;
  }
}

/**
 * #11731: reachable but read-only (a provider's `default_transaction_read_only
 * = on`, or a standby). `select 1` still succeeds there, so readiness needs
 * this to report `db-read-only` instead of claiming a healthy database.
 * Throws on failure; the readiness evaluator reports it and treats the
 * answer as unknown. A read-only answer also sets the pool flag that gates
 * the read-only log throttle (#11741).
 */
async function checkDatabaseReadOnly(): Promise<boolean> {
  return runWithSystemDbAccess(async () =>
    observeReadOnlyProbeResult(await db.execute(sql.raw(TRANSACTION_READ_ONLY_PROBE_SQL))),
  );
}

async function checkRedisConnectivity(): Promise<boolean> {
  try {
    const redis = getRedis();
    if (!redis) {
      return false;
    }

    await redis.ping();
    return true;
  } catch (error) {
    console.error('[startup] Redis connectivity check failed:', error);
    return false;
  }
}

async function runStartupChecks(): Promise<void> {
  const [dbOk, redisOk] = await Promise.all([
    checkDatabaseConnectivity(),
    checkRedisConnectivity()
  ]);

  startupChecks.dbOk = dbOk;
  startupChecks.redisOk = redisOk;

  if (REQUIRE_DB_ON_STARTUP && !dbOk) {
    throw new Error('Database is required at startup but is unreachable');
  }

  if (REQUIRE_REDIS_ON_STARTUP && !redisOk) {
    throw new Error('Redis is required at startup but is unreachable');
  }

  if (envFlag('MCP_OAUTH_ENABLED', false) && !redisOk) {
    throw new Error('Redis is required at startup when MCP OAuth is enabled');
  }
}

/**
 * #14262: how long SIGTERM lets a running operator drain finish before it
 * closes what is left at once. The default drain window; the multi-API
 * override's stop grace (deploy/docker-compose.multi-api.yml) covers it plus
 * every phase below at its timeout (multiApiShippedTopology.test.ts adds them up).
 */
const SHUTDOWN_DRAIN_WAIT_MS = 300_000;

async function shutdownRuntime(signal: NodeJS.Signals): Promise<void> {
  if (shutdownInProgress) {
    return;
  }

  shutdownInProgress = true;
  console.log(`[shutdown] Received ${signal}, shutting down gracefully...`);
  publishServingStateSoon('shutdown');
  // The start-up policy pass holds one database connection: cancel it now and
  // wait for it (bounded) in the drain phase, before the database goes away.
  const policyPassStopped = policyPredicatePass?.stop() ?? Promise.resolve();

  // The sampler is already unref'd, so this is tidiness rather than a
  // requirement — it just stops starvation warnings from being emitted about a
  // process that is deliberately winding down and no longer serving traffic.
  stopEventLoopMonitor();
  stopAdmissionControl();
  stopInstanceRegistry();
  // #3214. Also already unref'd, so this is tidiness — but it additionally stops
  // the watchdog opening a fresh probe connection while the pool is draining,
  // which would report `database-unreachable` about a process that is simply
  // shutting down.
  stopDbPoolHealthMonitor();
  stopWedgedBackendMonitor();
  stopReadOnlySessionRecovery();
  stopDbStorageSampler();
  stopMetricStorageSampler();
  // #11741: deferred startup writes (CIS catalog seed, patch-settings repair)
  // must not retry against a pool that is draining.
  stopDeferredWrites();
  stopRedisMemoryMonitor();
  // #11731: a deferred binary registration must not start against a pool
  // that is draining. Nor must a network retry of the boot sync (#11641).
  stopDeferredBinarySyncRetry();
  stopGithubSyncRetry();
  // #14533 round 4: the relay recovery loop must not claim the shard or start
  // a consumer while the process shuts down. No attempt starts after this; an
  // attempt in flight is awaited by shutdownAgentCommandRelayWorker() later.
  void stopAgentCommandRelayRecovery();
  if (auditRetryInterval) {
    clearInterval(auditRetryInterval);
    auditRetryInterval = null;
  }

  // #14262: with API slots, no agent socket outlives this point. A drain that
  // is running finishes first (bounded; the multi-API override's stop grace
  // covers it). The stops above are timers and retry loops only: the relay
  // consumer, the shard and the registry entry stay until the phases below,
  // so the agents still here keep getting their commands. What is left is
  // then closed at once, with a window the other processes can absorb,
  // before any handler can meet a closed pool. With no slots there is no
  // drain and this is skipped (main).
  if (getApiProcessDrain()) {
    try {
      const closedForShutdown = await closeAgentSocketsForShutdown(SHUTDOWN_DRAIN_WAIT_MS);
      console.log(`[shutdown] closed ${closedForShutdown ?? 0} agent socket(s) with a drain hint`);
    } catch (err) {
      // Shutdown goes on: the sockets then end with the process, as on main.
      console.error('[shutdown] closing agent sockets before shutdown failed:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }
  // Best-effort final drain of pending audit retries. Bounded by a hard
  // 5s timeout so a stuck DB doesn't block the rest of shutdown.
  // Pending aggregated refusal counts are written first, so their rows join
  // the drain (services/refusalAuditAggregator.ts).
  const boundedAuditDrainTask = () => drainAuditWritesForShutdown(5_000);

  // #3922: the LLM egress audit queue is in-process and fire-and-forget, so
  // anything still pending at SIGTERM is simply lost unless we wait for it.
  // Same 5s ceiling as the audit retry drain above — an unreachable database
  // must not turn a rolling restart into a hang. Runs in the `drain` phase,
  // which fully settles before the `db` phase closes the pool, so a pending
  // write no longer races the teardown; anything still outstanding at the 5s
  // ceiling is swallowed and reported by the recorder rather than failing
  // shutdown.
  const boundedLlmEgressDrainTask = async () => {
    await Promise.race([
      drainLlmEgressQueue(),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);
  };

  const dbCloseTask = async () => {
    const closeDb = dbModule.closeDb;
    if (typeof closeDb === 'function') {
      await closeDb();
    }
  };

  // wave 3.5d-b (#4086): the manually-curated shutdown list used to live
  // here. It is now sourced from the registry — an entry contributes a
  // shutdown task as soon as its module has been LOADED (registered before
  // its init() runs; see workerRegistry.ts's `runEntries`), so a worker whose
  // init() throws partway still gets torn down here. That matches the
  // pre-refactor static list, which called every one of its ~103 shutdown
  // fns unconditionally regardless of whether that worker's init had
  // succeeded. Only an entry that was never selected for this role (and so
  // never loaded at all) contributes nothing. Tasks still run concurrently
  // via `Promise.allSettled` inside the 'workers' phase below, so relative
  // order within the list carries no runtime significance.
  const workerShutdownTasks = await buildWorkerShutdownTasks(breezeRole());

  // Stop accepting requests BEFORE tearing down workers/Redis/DB. Otherwise a
  // heartbeat that arrives mid-shutdown hits an already-closed Postgres pool,
  // returns HTTP 500, and permanently wedges the agent's heartbeat loop
  // (cause of fleetwide false-offline after a restart).
  if (server) {
    const httpServer = server as unknown as import('http').Server;
    // Make readiness fail so any load balancer stops routing to us. The
    // evaluator short-circuits on `shutdownInProgress` (already set above);
    // dropping the cache too means no probe can be served a stale "ready".
    readiness.invalidate();
    httpServer.close();                 // stop accepting NEW connections
    if (typeof httpServer.closeIdleConnections === 'function') {
      httpServer.closeIdleConnections(); // drop idle keep-alive sockets now
    }
    // Bounded grace for in-flight requests to finish, then force-close stragglers
    // so server.close() can't hang on keep-alive connections.
    await new Promise<void>((resolve) =>
      setTimeout(resolve, envInt('SHUTDOWN_DRAIN_MS', 5000))
    );
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
  }

  const report = await runShutdownPhases([
    // 1. Final local drains that need DB/Redis still up.
    { name: 'drain', tasks: [boundedAuditDrainTask, boundedLlmEgressDrainTask, () => policyPassStopped] },
    // 2. Every worker/consumer close — concurrent, as today, but now
    //    guaranteed to fully settle before shared infrastructure goes away.
    workersShutdownPhase(workerShutdownTasks),
    // 3. Producer queues + dispatchers (they enqueue INTO Redis; workers are gone).
    {
      name: 'queues',
      tasks: [
        shutdownEventDispatcher,
        // Execution plane W05: the chat run bridge owns its own per-org ioredis
        // subscribers. A leaked one keeps the process alive past SIGTERM, which
        // is how a rolling deploy turns into a stuck pod.
        shutdownChatRunBridge,
        // W06: the loopback model gateway — revokes every grant (aborting in-flight
        // upstream calls) once the workers that hold them have settled.
        closeModelGateway,
        shutdownEventDispatchWorker,
        shutdownEventDispatchQueue,
        shutdownAgentCommandRelayWorker,
        // #13656 W2c: agent sockets can stay open until the process exits, so
        // these stop only now, before Redis and the DB pool do.
        stopAgentDisconnectSubscriber,
        // #13656 W2d: waiters can be settled from other processes until exit.
        stopClusterWaiterSubscriber,
        stopAgentSocketRecheck,
        stopCommandReconcileSweep,
        // #13656 W3b: sessions that wait for their agent, then the pending
        // repeats of a session's stop; before the relay queues they use.
        stopAgentReconnectGrace,
        stopAgentStopDelivery,
        // #4134: per-instance producer handles (shared connection; hygiene).
        shutdownAgentCommandRelayQueue,
        // #14262: the sweep that closes a socket opened after the shutdown close.
        () => getApiProcessDrain()?.stop(),
      ],
    },
    // 3b. W05: the cluster cache subscriber owns its own duplicate connection.
    { name: 'cluster-cache-bus', tasks: [() => getClusterCacheBus().stop()] },
    // 4. Event bus releases its borrowed connection reference (no quit — Task 2).
    { name: 'eventbus', tasks: [async () => getEventBus().close()] },
    // 5. The ONLY owner of the Redis quits.
    { name: 'redis', tasks: [closeRedis] },
    // 6. DB pool.
    { name: 'db', tasks: [dbCloseTask] },
    // 7. Sentry flush (bounded internally at 2s).
    { name: 'sentry', tasks: [() => flushSentry()], timeoutMs: 5_000 },
  ]);
  const failed = report.failures.length > 0;
  const timedOutSuffix = report.timedOutPhases.length > 0
    ? ` (timed-out phase(s): ${report.timedOutPhases.join(', ')})`
    : '';
  if (failed) {
    console.error(`[shutdown] Completed with ${report.failures.length} failure(s)${timedOutSuffix}`);
  } else {
    console.log(`[shutdown] Complete${timedOutSuffix}`);
  }
  process.exit(failed ? 1 : 0);
}

function installSignalHandlers(): void {
  const onSignal = (signal: NodeJS.Signals) => {
    // Second signal while a graceful shutdown is running: operator (or
    // orchestrator) wants out NOW. Deterministic force-exit beats Node's
    // default handler ambiguity.
    process.once(signal, () => {
      console.error(`[shutdown] Second ${signal} — forcing exit`);
      process.exit(130);
    });
    void shutdownRuntime(signal);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  // A stop that came during the start (#15349).
  const waiting = startupStopGuard.handOver();
  if (waiting) onSignal(waiting);

  // Guard against unhandled rejections from the Claude Agent SDK's
  // fire-and-forget handleControlRequest. When a session is closed while
  // an MCP tool is still in-flight, the SDK tries to write a response to
  // the dead subprocess and throws "ProcessTransport is not ready for writing".
  // This is a benign race condition — log it instead of crashing the process.
  process.on('unhandledRejection', (reason) => {
    if (isBenignRejection(reason)) {
      const message = reason instanceof Error ? reason.message : String(reason);
      console.warn('[SDK] Suppressed benign unhandled rejection (session already closed):', message);
      return;
    }
    if (isRecoverablePostgresConnectionTeardown(reason)) {
      console.error('[db] Suppressed postgres connection-teardown write race; pool will reconnect (#1105):',
        reason instanceof Error ? reason.message : String(reason));
      captureException(reason instanceof Error ? reason : new Error(String(reason)));
      return;
    }
    // Attribution ADDS a culprit name to the log + Sentry tag ONLY. It does not
    // suppress or resolve the fault — the existing capture/telemetry behavior is
    // unchanged; we simply name the likely extension when its loaded code is in
    // the stack.
    const attributed = attributeExtensionError(reason, extensionRootsSnapshot());
    if (attributed) {
      console.error(`[FATAL] Unhandled rejection attributed to extension "${attributed}":`, reason);
    } else {
      console.error('[FATAL] Unhandled rejection:', reason);
    }
    captureException(
      reason instanceof Error ? reason : new Error(String(reason)),
      undefined,
      attributed ? { extension: attributed } : undefined,
    );
  });

  // #1379 B4 — a synchronous uncaughtException otherwise tears the process
  // down with no telemetry. Capture + flush before exit; reuse the benign
  // suppression list so SDK races don't crash us.
  process.on('uncaughtException', (err) => {
    if (isBenignRejection(err)) {
      console.warn('[SDK] Suppressed benign uncaught exception:', err.message);
      return;
    }
    // A dropped DB connection's orphaned buffered write (postgres@3) throws
    // outside every async frame. The driver already discards the connection
    // and reconnects, so surviving it keeps the API up instead of crash-
    // looping and logging out every active session on restart (#1105).
    if (isRecoverablePostgresConnectionTeardown(err)) {
      console.error('[db] Suppressed postgres connection-teardown write race; pool will reconnect (#1105):', err.message);
      captureException(err);
      return;
    }
    // Attribution ADDS a culprit name/tag ONLY — the crash path below (flush +
    // exit(1)) is preserved exactly so the supervisor still restarts us.
    const attributed = attributeExtensionError(err, extensionRootsSnapshot());
    if (attributed) {
      console.error(`[FATAL] Uncaught exception attributed to extension "${attributed}":`, err);
    } else {
      console.error('[FATAL] Uncaught exception:', err);
    }
    captureException(err, undefined, attributed ? { extension: attributed } : undefined);
    // Best-effort drain, then exit non-zero so the supervisor restarts us.
    void flushSentry().finally(() => process.exit(1));
  });
}

async function bootstrap(): Promise<void> {
  // Fail closed BEFORE any side-effectful step (wave 3.5d-b, #4086): this
  // binary (`dist/index.cjs`) is the api/all entrypoint. A worker-role
  // process must boot via `dist/worker.cjs` instead, which never imports the
  // route graph or agent-socket modules this file pulls in at the top.
  if (breezeRole() === 'worker') {
    console.error('[boot] BREEZE_ROLE=worker cannot run the API entrypoint (dist/index.cjs) — use dist/worker.cjs');
    process.exit(78); // EX_CONFIG
  }

  // #11741: one line per source per minute for read-only database errors
  // (SQLSTATE 25006) instead of a stack per failed write. First, so every
  // later path that can log one goes through it.
  installReadOnlyLogThrottle();

  console.log(`Breeze API starting on port ${port}...`);
  // #7024: BREEZE_VERSION edited without new image digests — say so at boot.
  warnOnVersionMismatch();

  // Initialize error reporting first so failures during the rest of startup
  // (migrations, seeds, self-tests) and the global onError/unhandledRejection
  // handlers are actually captured. No-op unless SENTRY_DSN is set.
  initSentry();

  // #3022 — start measuring event-loop lag immediately after Sentry, and before
  // migrations/startup checks, so a stall is observable for the whole life of
  // the process rather than only once it is serving traffic. The monitor is a
  // native histogram plus one unref'd interval; it holds nothing open and adds
  // no per-request work. Reports go to the console always, and to Sentry on a
  // throttle (a single stall produces a run of breaching samples, and this repo
  // has twice had an unthrottled recurring warning exhaust the event quota).
  const eventLoopMonitor = startEventLoopMonitor({
    onSample: createStarvationReporter({
      thresholdMs: getEventLoopStarvationThresholdMs,
      capture: (message, tags) =>
        captureMessage(message, { eventCode: 'event_loop_starvation', tags }),
    }),
  });
  // Say whether the instance can see its own loop, and at what settings. Without
  // this line a disabled or mistuned monitor is completely silent: every
  // CONNECT_TIMEOUT diagnosis degrades to "unknown" and the only other evidence
  // is a Prometheus series nobody is alerting on yet. Printing the effective
  // interval also makes a misparsed env var (parseInt('2s') === 2) visible.
  if (eventLoopMonitor) {
    // Both thresholds are printed because they can differ: the warn threshold is
    // the operator's knob, while CONNECT_TIMEOUT attribution caps it at the
    // connect budget so a raised warn value cannot mis-attribute a timeout.
    // Printing only the former would advertise 15000ms while diagnosis applied
    // 10000ms.
    console.log(
      `[event-loop] Lag monitor started (interval ${eventLoopMonitor.intervalMs}ms, `
      + `warn threshold ${getEventLoopStarvationThresholdMs()}ms, `
      + `CONNECT_TIMEOUT attribution threshold ${getConnectTimeoutStarvationThresholdMs()}ms)`,
    );
    // A sampling interval coarser than the warn threshold leaves a blind spot
    // one interval wide, which degrades every diagnosis in it to "unknown".
    if (eventLoopMonitor.intervalMs > getEventLoopStarvationThresholdMs()) {
      console.warn(
        `[event-loop] EVENT_LOOP_MONITOR_INTERVAL_MS (${eventLoopMonitor.intervalMs}ms) exceeds the `
        + `starvation threshold (${getEventLoopStarvationThresholdMs()}ms). Stalls shorter than one `
        + `sampling interval cannot be observed, so CONNECT_TIMEOUT causes will report "unknown" (#3022).`,
      );
    }
  } else {
    console.warn(
      '[event-loop] Lag monitor DISABLED via EVENT_LOOP_MONITOR_DISABLED — Postgres '
      + 'CONNECT_TIMEOUT errors will report cause "unknown" because starvation can be '
      + 'neither ruled in nor out (#3022).',
    );
  }

  // Inject the CONNECT_TIMEOUT classifier into the Sentry layer. It is wired
  // here rather than imported by services/sentry.ts so that module stays a leaf
  // — see setConnectTimeoutClassifier for the import-graph reason. Must follow
  // startEventLoopMonitor: before the monitor runs, every diagnosis correctly
  // reports 'unknown' rather than guessing.
  setConnectTimeoutClassifier(safeDiagnoseConnectTimeout);

  // Validate configuration before anything else — fail fast on missing/insecure secrets.
  // The validated config is stored as a singleton; retrieve later via getConfig().
  const config = validateConfig();

  // #3214 — pool-health watchdog.
  //
  // Ordering, both constraints: it must follow setConnectTimeoutClassifier
  // (nothing is counted until that is wired, so an earlier start would only give
  // it an empty window), and it must follow validateConfig — its probe builds a
  // connection URL straight from the environment, so starting first lets a short
  // interval fire a probe against unvalidated config and report the resulting
  // misconfiguration as a database fault.
  //
  // Steady-state cost is one unref'd timer tick; the fresh-connection probe opens
  // a socket only once the timeout rate has already breached the threshold.
  const dbPoolHealthIntervalMs = startDbPoolHealthMonitor();
  if (dbPoolHealthIntervalMs === null) {
    console.warn(
      '[db-pool-health] Watchdog DISABLED via DB_POOL_HEALTH_DISABLED — a poisoned '
      + 'postgres.js pool will decay silently until someone notices the 503s (#3214).',
    );
  } else {
    console.log(
      `[db-pool-health] Watchdog started (interval ${dbPoolHealthIntervalMs}ms, `
      + `window ${getDbPoolHealthWindowMs()}ms, probe threshold `
      + `${getDbPoolHealthMinTimeouts()} CONNECT_TIMEOUT(s) per window)`,
    );
  }

  // #6048 — wedged-backend detector. Started alongside the watchdog above and
  // on the same constraints, but on its OWN cadence and threshold, because the
  // failure it watches for produced zero CONNECT_TIMEOUTs and would never have
  // crossed the watchdog's probe threshold.
  const wedgedBackendIntervalMs = startWedgedBackendMonitor();
  if (wedgedBackendIntervalMs === null) {
    console.warn(
      '[db-wedged-backend] Detector DISABLED — a pool slot lost to a connection wedged in '
      + 'active/ClientRead will stay lost, and invisible, for the life of the process (#6048).',
    );
  } else {
    console.log(
      `[db-wedged-backend] Detector started (interval ${wedgedBackendIntervalMs}ms, `
      + `threshold ${getWedgedBackendMinAgeMs()}ms)`,
    );
  }

  await initializeDatabaseForStartup({
    autoMigrateEnabled: process.env.AUTO_MIGRATE !== 'false',
    production: config.NODE_ENV === 'production',
    // #6605: report retirements this upgrade crosses before migrating, and
    // record the running version after. Report-only; never blocks boot.
    upgradeChecks: true,
  });

  // #11741: pooled sessions opened while the database was read-only keep that
  // default after it becomes writable; recycle them instead of waiting out
  // max_lifetime. One pooled `select` per interval while all is well.
  startReadOnlySessionRecovery();
  // #11732: database size + DB_STORAGE_LIMIT_GB for the storage headroom
  // alerts. One pg_database_size() per 5 minutes.
  startDbStorageSampler();
  // #14216: bytes per metric table, one catalog query per 5 minutes.
  startMetricStorageSampler();
  // Migrations may have changed role_permissions (W02 seeded agreements:* and
  // back-filled it onto every role holding the equivalent contracts grant), and
  // the permission resolver caches UserPermissions for CACHE_TTL = 5 minutes
  // (services/permissions.ts:36-37). A warm replica in a rolling deploy would
  // otherwise serve pre-migration grants — a 403 on a surface the operator can
  // see they have access to — until the TTL expired. Calling this with no
  // userId bumps the shared Redis version key, so every replica invalidates at
  // once rather than each aging out independently.
  await clearPermissionCache();
  // Wisp W02: re-evaluate a user's delegation grants whenever their permission
  // authority changes (pause on lost access, lift its own pauses on recovery).
  if (wispEnabled()) installWispGrantHooks();
  console.log(`[config] Validated: NODE_ENV=${config.NODE_ENV}, port=${config.API_PORT}`);
  // Wisp autonomy ladder W03b (#12956, plan D13 / S1): the four inputs of
  // wispActingAvailable, so each API instance's effective acting settings are on record.
  console.log('[wisp] acting inputs', JSON.stringify(wispActingInputsSummary()));
  if ((process.env.AGENT_BACKUP_SERVER_URL ?? '').trim()) {
    console.log(`[config] AGENT_BACKUP_SERVER_URL active: ${process.env.AGENT_BACKUP_SERVER_URL!.trim()}`);
  }
  // Say which way the break-glass switch actually landed. An operator who set
  // `off` in .env but never threaded it through the deployed compose file gets
  // the empty-string default (= enforce) and is still locked out, with nothing
  // in the logs explaining why. Compose drift is a documented failure mode here.
  if (config.IP_ALLOWLIST_ENFORCEMENT_MODE === 'off') {
    console.warn('[config] IP_ALLOWLIST_ENFORCEMENT_MODE=off — partner IP allowlists are GLOBALLY DISABLED (break-glass).');
  } else {
    console.log('[config] IP allowlist enforcement: enforce');
  }

  // Built-in (first-party, statically imported) extensions — the ONE extension
  // delivery path. Migration -> tenancy -> stage -> validate -> activate -> web
  // asset, with no artifact acquisition/verification: the code ships inside the
  // core image, which is its own supply-chain boundary. Core migrations already
  // ran (initializeDatabaseForStartup above). Any failure aborts boot —
  // built-ins are required code, not optional deployments.
  await loadBuiltinExtensions({
    registry: extensionContributionRegistry,
    stateStore: extensionStateStore,
  });

  try {
    await bootstrapPlatformAdmins();
  } catch (err) {
    console.error('[startup] Platform admin bootstrap failed (non-fatal):', err);
  }

  registerAllEffectProbes(); // Recipe Library E4: provider effect probes, registered once

  await runStartupChecks();

  // #6452 — Redis memory watchdog. Started after runStartupChecks so the
  // client has had its first connect attempt; the watchdog itself tolerates
  // Redis being down (a failed tick just counts against
  // breeze_redis_memory_check_failures) and keeps retrying on its own
  // interval, same as the other watchdogs below.
  const redisMemoryIntervalMs = startRedisMemoryMonitor();
  if (redisMemoryIntervalMs === null) {
    console.warn(
      '[redis-memory] Watchdog DISABLED via REDIS_MEMORY_MONITOR_DISABLED — a full '
      + 'noeviction Redis instance will surface only as a failed login or a stuck '
      + 'queue (#6452).',
    );
  } else {
    console.log(`[redis-memory] Watchdog started (interval ${redisMemoryIntervalMs}ms)`);
  }

  // #3128: advisory scan for PAM rules pinned to a risk tier no tool resolves
  // to any more. Tool tiers are static code, so a deploy is the only moment a
  // stored rule can go stale — boot is exactly when to look. Never throws;
  // runs after loadBuiltinExtensions so extension tool tiers are resolvable.
  await reportStalePamRuleTiers();

  // Initialize MCP bootstrap module. Loads auth tools (send_deployment_invites,
  // configure_defaults) so they are ready before the first request. The unauth
  // tools (create_tenant, verify_tenant, attach_payment_method) were deleted in
  // Phase 3; the IS_HOSTED startup check is also gone.
  await initMcpBootstrapForStartup();

  try {
    await runWithSystemDbAccess(async () => {
      await seedBuiltInPlaybooks();
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('relation "playbook_definitions" does not exist')) {
      console.warn('[startup] Playbook table not yet created — skipping seed (run migrations first)');
    } else {
      console.error('[startup] Failed to seed built-in playbooks:', err);
    }
  }

  // #13656 W4f: no unique key protects the next three seeds, so each runs under
  // a lock on its own transaction when several processes boot together.
  try {
    await runBootSeed('system-script-library', async () => {
      const ensured = await ensureSystemLibraryScripts();
      if (ensured.created > 0 || ensured.updated > 0) {
        console.log(
          `[startup] System script library ensured: ${ensured.created} created, ${ensured.updated} updated`
        );
      }
    });
  } catch (err) {
    console.error('[startup] Failed to ensure system script library:', err);
  }


  try {
    await runBootSeed('audit-baseline-templates', async () => {
      const seeded = await seedDefaultAuditBaselines();
      if (seeded.created > 0) {
        console.log(`[startup] Seeded ${seeded.created} audit baseline template(s)`);
      }
    });
  } catch (err) {
    console.error('[startup] Failed to seed audit baseline templates:', err);
  }

  try {
    // Takes the seed lock itself, once per batch.
    const result = await backfillC2cConnectionSecrets();
    if (result.updated > 0) {
      console.log(`[startup] Encrypted C2C secrets for ${result.updated} connection(s)`);
    }
  } catch (err) {
    console.error('[startup] Failed to backfill C2C connection secrets:', err);
  }

  // AI patch agent W01 (#5747, #5382): partner-wide patch agents enabled
  // before the default-cadence hook shipped have no schedule and never run.
  // Idempotent (per-agent advisory lock + existing-row check) and manages its
  // own system DB context, so it is safe on every boot and every replica.
  try {
    await backfillDefaultPatchSchedules();
  } catch (err) {
    console.error('[startup] Failed to backfill default patch schedules:', err);
  }

  // #9933: devices removed before dynamic groups started excluding
  // decommissioned devices kept their non-pinned dynamic rows. Enqueue the
  // normal device.created re-evaluation for each; once the jobs run the query
  // finds nothing, so this is a no-op on later boots. Not awaited: it only
  // enqueues, and boot should not wait on Redis round-trips per device.
  void reconcileDecommissionedDynamicMemberships()
    .then((result) => {
      if (result.scanned > 0) {
        console.log(`[startup] Queued dynamic-group re-evaluation for ${result.enqueued} removed device(s) (${result.failed} failed)`);
      }
    })
    .catch((err) => {
      console.error('[startup] Failed to reconcile removed devices out of dynamic groups:', err);
    });

  // Register local agent binaries in DB and optionally sync to S3 (BINARY_SOURCE=local only)
  //
  // #6098: deliberately NOT wrapped in runWithSystemDbAccess. syncBinaries()
  // does GitHub release/manifest fetches (BINARY_SOURCE=github, and as a
  // local-mode fallback) — wrapping the whole call in a system DB context
  // held a pooled connection idle-in-transaction across that network phase
  // for the entire boot (verified: 2.7s hold, the #1105 safeFetch tripwire
  // fired x10). syncBinaries() and everything it calls now open their own
  // short withSystemDbAccessContext around only their DB reads/writes, so no
  // ambient context is needed — or wanted — here.
  const binarySource = (process.env.BINARY_SOURCE || 'github').trim().toLowerCase();
  try {
    await syncBinaries();
  } catch (err) {
    if (binarySource === 'local') {
      console.error('[startup] Binary sync failed in BINARY_SOURCE=local mode (fatal):', err);
      throw err;
    }
    console.error('[startup] Binary sync failed (non-fatal in github mode):', err);
    // #11641: a network failure is retried in the background with backoff
    // (logged per attempt, explicit error when the retries run out). Not
    // inline: the server only starts listening after this returns.
    scheduleGithubSyncRetry(err);
  }

  // #6263 W03b: upsert the built-in YARA pack from this release's signed
  // manifest. Deliberately NOT awaited: it fetches the release asset and runs
  // the breeze-yarac pre-check (up to minutes), and a pack problem must never
  // block or crash boot. It never rejects (every failure logs and returns
  // 'skipped', leaving the published built-in set as it was) and opens its
  // own system DB context outside any ambient one. Every replica runs it; an
  // advisory lock plus the strictly-newer version check make that a no-op
  // after the first.
  void syncBuiltinYaraPack()
    .then((outcome) => console.log(`[startup] Built-in YARA pack: ${outcome}`))
    .catch((err) => console.error('[startup] Built-in YARA pack sync failed unexpectedly:', err));

  // Keeps the regular-MSI download cache (installerBuilder.ts) warm from a
  // background timer instead of the request path: the installer routes that
  // consume it all run inside an ambient DB transaction opened by auth
  // middleware before their handlers run, so there is no place inside those
  // handlers to fetch before "entering" that transaction. Deliberately not
  // awaited — its own first fetch runs in the background and must not add
  // GitHub network latency to boot; a request that lands before the first
  // warm completes still gets its own bounded fetch via fetchRegularMsi's
  // existing cache-miss fallback.
  startRegularMsiCacheWarmer();
  // AI model registry W01 (#7599): keep the in-process ai_platform_models
  // snapshot warm for the synchronous hot paths (Agent SDK thinking options,
  // token-price fallback). Not awaited; until the first load lands, those
  // paths use the W00 bootstrap rules.
  startPlatformModelSnapshotRefresher();
  // AI model registry W03 (#7601): the platform key serves only us/global
  // (W01 D3). Non-fatal: an unsupported AI_PLATFORM_INFERENCE_GEO takes
  // platform models offline (residency_unavailable), so say so at boot.
  warnOnUnsupportedPlatformInferenceGeo();

  // Boot-time self-test for every deployment that signs its own update
  // manifests: round-trip a synthetic manifest through sign + validate. If this
  // fails, agent updates would silently 409 at runtime (#625). Fail fast so
  // operators see the problem during `docker compose up` rather than after
  // agents are stuck.
  //
  // BINARY_SOURCE=local has always signed locally. BYO signing added a second
  // such path: github mode against an OVERRIDDEN repository re-signs each
  // update manifest with the per-deployment key, so it depends on exactly this
  // machinery too. Without covering it, a BYO deployment with a rotated
  // APP_ENCRYPTION_KEY boots clean, reports healthy, and only fails later when
  // every re-sign throws mid-sync.
  const { isOfficialReleaseSource } = await import('./services/releaseSource');
  const signsOwnManifests =
    (process.env.BINARY_SOURCE || 'github').trim().toLowerCase() === 'local'
    || !isOfficialReleaseSource();
  if (signsOwnManifests) {
    try {
      const { runManifestSelfTest } = await import('./services/binarySync.selftest');
      await runWithSystemDbAccess(async () => {
        await runManifestSelfTest();
      });
    } catch (err) {
      console.error('[startup] Manifest signing self-test failed:', err);
      throw err;
    }
  }

  // M2 D1: physical topology producer authorities (discovery target, UniFi
  // controller site). Default-deny when absent, so install before serving.
  registerTopologyPhysicalAuthorities();

  // Model gateway: before every upstream dial, refuse a grant whose connection
  // was disconnected or re-keyed/re-pointed (on any replica) since it was
  // issued. Installed before serving, so no request can dial without it.
  registerGatewayConnectionCheck();

  // W05 (#8144): subscribe to cluster cache invalidations before serving, so a
  // write on another instance reaches this one's hot-path caches. Bounded at
  // 1 s and never throws; without Redis the caches stay TTL-only.
  const clusterCacheOutcome = startupChecks.redisOk ? await getClusterCacheBus().start() : 'unavailable';
  // A configured Redis absent at init: not awaited (it would only wait out the timeout); the bus retries until it subscribes (#8638).
  if (!startupChecks.redisOk && isRedisConfigured()) void getClusterCacheBus().start();
  if (clusterCacheOutcome === 'subscribed') console.log('[clusterCache] subscriber subscribed');
  else console.warn(`[clusterCache] subscriber ${clusterCacheOutcome}: hot-path caches on this instance are TTL-only until it subscribes`);

  // #4134: take this instance's relay shard before any agent socket can name
  // it in a presence lease (producers answer `offline` for a shard without an
  // owner). The consumer itself starts in initializeWorkers(). Never throws.
  if (breezeRole() !== 'worker' && startupChecks.redisOk) await claimAgentCommandRelayShard();
  // #13656 W2a: the shard owner key just claimed is this process's entry in
  // the live-instance registry; this loop only reads the registry and
  // publishes the topology (a second live BREEZE_ROLE=all process is flagged).
  if (breezeRole() !== 'worker') startInstanceRegistry();

  // W08: start sampling only after migrations and boot work, so their stalls
  // never enter the controller's history. Admission never affects /ready.
  startAdmissionControl();
  // #13913: automatic statement preparation (DB_AUTO_PREPARE=on) counts
  // executions only from here: migrations, the inline first-install seed()
  // and the boot seeds above share this pool and must not use up its cap. The
  // detached startup tasks launched below run under withoutAutoPrepareCounting.
  // A no-op when the flag is off.
  startAutoPrepareCounting();
  startupStopGuard.finishBootBeforeStop();
  server = serve({
    fetch: app.fetch,
    port
  });
  // #13765: outlast the proxy's idle timeout, or it reuses connections the
  // API has just closed and answers the request with 502.
  applyHttpServerTimeouts(server);

  // #9372: one non-blocking TURN preflight (never rejects, never delays boot).
  startTurnPreflight(process.env).catch(() => {
    console.warn('[turn-preflight] preflight failed unexpectedly');
  });

  injectWebSocket(server);
  // #13656 W2c: from the first socket on, whatever Redis or the workers below
  // do: the periodic re-check needs neither, and the subscriber retries until
  // Redis answers. Neither blocks boot; both are no-ops on the worker role.
  startAgentSocketRecheck();
  startAgentDisconnectSubscriber();
  // #13656 W2d: waiters across processes; the same retrying loop, it does not block boot and is a no-op on the worker role.
  startClusterWaiterSubscriber();
  // #14621: does nothing on the worker role, or while COMMAND_RECONCILE is off.
  startCommandReconcileSweep();

  console.log(`Breeze API running at http://localhost:${port}`);
  console.log(`WebSocket endpoint available at ws://localhost:${port}/api/v1/agent-ws/:id/ws`);

  // #13913: one-shot boot work launched after counting started (above). Each
  // task can loop one statement over every partner or row; inside this scope
  // those executions never count toward, or take, an automatic-preparation
  // slot. Only these detached launches are wrapped: the scope follows their
  // async chains, and nothing long-lived is started in here.
  withoutAutoPrepareCounting(() => {
    // Built-in CPU / memory / disk monitors for partners created before the
    // feature shipped. Detached and AFTER the listener is up: hundreds of
    // partners × ~40 queries each must never delay /health. One-time per partner
    // (partners.settings marker), each partner its own transaction; opt out with
    // BREEZE_BUILTIN_MONITORS_AUTOSEED=false.
    void runStartupTaskWithRetry('built-in monitors provisioning', () => ensureBuiltInMonitorsForAllPartners(), {
      hasFailures: (r) => r.failed > 0,
      onFailure: ({ attempt, error, result }) =>
        console.error(`[startup] Built-in monitors provisioning attempt ${attempt + 1} failed:`, error ?? `${result?.failed} partner(s) failed`),
    })
      .then((result) => {
        if (result.provisioned > 0 || result.failed > 0) {
          console.log(
            `[startup] Built-in monitors provisioned for ${result.provisioned} partner(s), ${result.failed} failed`
          );
        }
      })
      .catch((err) => {
        console.error('[startup] Failed to provision built-in monitors:', err);
      });

    // #6958: move every partner's provisioned DNS built-in rows forward to the
    // code-pinned version. Forward-only (an older replica booting never reverts
    // a newer pin), one row-locked transaction per catalog row, per-row failures
    // counted rather than thrown. Detached after serve() like the task above.
    void runStartupTaskWithRetry('pinned built-in package refresh', () => refreshPinnedBuiltinPackages(), {
      hasFailures: (r) => r.failed > 0,
      onFailure: ({ attempt, error, result }) =>
        console.error(`[startup] pinned built-in package refresh attempt ${attempt + 1} failed:`, error ?? `${result?.failed} row(s) failed`),
    })
      .then((result) => {
        // Counts are from the last attempt. Rows still failing after the retries
        // are already in Sentry per key; surface the exhaustion as an error too.
        const line = `[startup] pinned built-in package refresh: refreshed ${result.refreshed}, failed ${result.failed}`;
        if (result.failed > 0) console.error(`${line} (retries exhausted)`);
        else console.log(line);
      })
      .catch((err) => {
        console.error('[startup] pinned built-in package refresh failed:', err);
      });

    // Notification-channel secrets in partner/org/site settings are sealed on
    // write; this seals values stored before that. Detached after serve() like
    // the built-ins above: readers open both forms, so nothing waits on it.
    // Idempotent — once every value is sealed it finds nothing to do.
    void runStartupTaskWithRetry('settings secret sealing', () => sealUnsealedSettingsSecrets(), {
      hasFailures: (r) => Object.values(r).some((s) => s.failed > 0),
      onFailure: ({ attempt, error }) =>
        console.error(`[startup] Sealing stored settings secrets attempt ${attempt + 1} failed:`, error ?? 'row failures'),
    })
      .then((result) => {
        const touched = Object.entries(result).filter(([, stats]) => stats.scanned > 0);
        if (touched.length > 0) {
          console.log(
            `[startup] Settings secrets sealed: ${touched
              .map(([table, s]) => `${table} ${s.sealed}/${s.scanned} row(s) (${s.contended} changed concurrently, ${s.failed} failed)`)
              .join('; ')}`,
          );
        }
      })
      .catch((err) => {
        console.error('[startup] Sealing stored settings secrets failed:', err);
        captureException(err, undefined, { area: 'settings_secret_backfill' });
      });

    // Staff and portal invites are sealed by the API on issue; this seals, once,
    // the invites an earlier release stored (they live 7 days), then records
    // completion in the database. Readers honour an unsealed invite only until
    // that record exists or a fixed time after this version first started,
    // whichever is first. Detached like the sweeps around it; retries in process
    // with backoff; safe on several replicas at once and a no-op once recorded.
    void runCachedInviteSealing()
      .then((outcome) => {
        const s = 'stats' in outcome ? outcome.stats : undefined;
        const counts = s
          ? `; ${s.sealed} sealed, ${s.alreadySealed} already sealed, ${s.skipped} left unsealed, `
            + `${s.unreadable} of another type, ${s.contended} changed concurrently`
          : '';
        if (outcome.status === 'already_complete') return;
        if (outcome.status === 'done' || outcome.status === 'superseded') {
          console.log(`[startup] Cached invites: ${outcome.status}${counts}`);
        } else if (outcome.status === 'expired' && !outcome.firstReport) {
          // Reported by the first boot that saw it.
          console.log('[startup] Cached invites: time limit passed earlier; unsealed invites are refused');
        } else {
          console.error(`[startup] Cached invites: ${outcome.status}${counts}; unsealed invites are refused once the time limit has passed`);
          captureException(new Error(`cached invite sealing ended: ${outcome.status}`), undefined, { area: 'cached_invite_sealing' });
        }
      })
      .catch((err) => {
        console.error('[startup] Sealing cached invites failed:', err);
        captureException(err, undefined, { area: 'cached_invite_sealing' });
      });

    // Backup destination credentials (backup_configs.provider_config) are sealed
    // on write by the column type; this seals rows stored before that. Detached
    // and idempotent like the settings sweep above — readers open both forms.
    void sealUnsealedBackupProviderConfigs()
      .then((stats) => {
        if (stats.scanned > 0) {
          console.log(
            `[startup] Backup destination credentials sealed: ${stats.sealed}/${stats.scanned} config(s) `
              + `(${stats.contended} changed concurrently, ${stats.failed} failed)`,
          );
        }
        if (stats.failed > 0 || stats.contended > 0) {
          captureException(
            new Error(`backup destination credential sealing left ${stats.failed} failed and ${stats.contended} contended config(s)`),
            undefined,
            { area: 'backup_provider_config_backfill' },
          );
        }
      })
      .catch((err) => {
        console.error('[startup] Sealing stored backup destination credentials failed:', err);
        captureException(err, undefined, { area: 'backup_provider_config_backfill' });
      });

    // Installer bootstrap tokens are stored as a keyed hash on issue; this hashes
    // the plaintext rows issued before that. Detached and idempotent like the
    // sweeps above — redemption matches both forms. A missing
    // ENROLLMENT_KEY_PEPPER rejects the whole sweep here (logged + reported),
    // never the boot.
    void hashLegacyInstallerBootstrapTokens()
      .then((stats) => {
        if (stats.scanned > 0) {
          console.log(
            `[startup] Installer bootstrap tokens hashed: ${stats.hashed}/${stats.scanned} token(s) `
              + `(${stats.contended} changed concurrently, ${stats.failed} failed)`,
          );
        }
        if (stats.failed > 0 || stats.contended > 0) {
          captureException(
            new Error(`installer bootstrap token hashing left ${stats.failed} failed and ${stats.contended} contended token(s)`),
            undefined,
            { area: 'installer_bootstrap_token_hash_backfill' },
          );
        }
      })
      .catch((err) => {
        console.error('[startup] Hashing stored installer bootstrap tokens failed:', err);
        captureException(err, undefined, { area: 'installer_bootstrap_token_hash_backfill' });
      });

    // W06 (#7604, D6): MCP_LLM_PROVIDER=openai-compatible → one env-managed
    // OpenAI-compatible connection + priced offering per partner (and the chat
    // default re-pointed once); unset → those connections are released. Each
    // partner's registry gate (ensurePartnerCutover, W08 bootstrap) runs FIRST
    // inside the bootstrap, so the gate can never undo it. Detached and retried on a
    // bounded schedule; idempotent across restarts and replicas (per-partner
    // registry lock). One Sentry event if it still ends incomplete; then, every
    // 10 minutes, partners created since boot get their connection. Never logs
    // the key.
    void runEnvOpenAiBootstrapAtBoot()
      .catch((err) => {
        console.error('[startup] MCP_LLM_* env bootstrap failed:', safeErrorMessage(err));
        captureException(reportableCutoverError(err), undefined, { area: 'ai_env_openai_bootstrap' });
      });

    // Storage keys that S3 backup destinations used before backups were written
    // only through storage sessions are recorded once, so each stays listed
    // until there is evidence it was disabled. Detached after serve() like the
    // backfills above; idempotent (a destination whose current key is recorded is
    // skipped) and never logs a key.
    void runStartupTaskWithRetry('backup storage key history', () => baselineCredentialHistory(), {
      hasFailures: (r) => r.failed > 0,
      onFailure: ({ attempt, error }) =>
        console.error(
          `[startup] Recording backup storage key history attempt ${attempt + 1} failed:`,
          error instanceof Error ? error.name : error ? 'unknown' : 'destination failures',
        ),
    })
      .then((result) => {
        if (result.recorded > 0 || result.failed > 0) {
          console.log(
            `[startup] Backup storage key history: ${result.recorded} recorded, ${result.failed} failed `
            + `(${result.scanned} S3 destination(s) scanned)`,
          );
        }
      })
      .catch((err) => {
        console.error('[startup] Recording backup storage key history failed:', err instanceof Error ? err.name : 'unknown');
        captureException(err, undefined, { area: 'backup_storage_key_history' });
      });

    // W05d — convert whatever legacy alerting the W05c release left unconverted,
    // retire what cannot convert (listed in the Monitors banner), then count what
    // is still unretired. Detached after serve() for the same reason as the
    // built-ins above; chained so the count runs AFTER the sweep and cannot fire
    // spuriously on the first boot after upgrade. Never refuses boot.
    void runLegacyAlertingRetirement({ retryDelaysMs: LEGACY_ALERTING_RETRY_DELAYS_MS })
      .then((r) => {
        console.log(
          `[startup] Legacy alerting retirement: ${r.partners} partner(s) swept, ${r.converted} converted, ` +
          `${r.retired} retired, ${r.failed} failed; ${r.skipped > 0 ? `${r.skipped} not processed; ` : ''}` +
          `unretired rules=${r.remaining.configPolicyAlertRules} watches=${r.remaining.configPolicyMonitoringWatches}`,
        );
      })
      .catch((err) => {
        console.error('[startup] Legacy alerting retirement failed:', err);
        captureException(err, undefined, { area: 'legacy_alerting_sweep' });
      });
  });

  // Explicit registration (wave 3.5d-b, #4086): the lazy worker registry only
  // loads `jobs/aiAgentRunner` for a process that runs global workers, so an
  // `api`-role process would never trigger the old module-scope side effect.
  // Must run before routes serve so the manual-trigger route always finds an
  // enqueuer registered, in every role.
  registerAiAgentEnqueuer();

  // Synchronous and MUST run before initializeWorkers(): the durable
  // subscriber registry (webhook fan-out, automation dispatch, notification
  // dispatch, policy alert bridge, DNS threat alerts) has to be fully
  // installed before the queue-mode dispatch worker — or any event published
  // during worker boot — can reach it (codex Q3 hole #2, #4085).
  registerAllEventSubscribers(buildWebhookFanoutDeps());

  // #4630 — dynamic device group membership re-evaluation. Purely in-process
  // handler registration (no Redis/queue), so it runs unconditionally in
  // every role, same as registerAllEventSubscribers above.
  initializeDeviceEventHandlers();

  await initializeWorkers();
  servingBootComplete = true;
  // A deploy drains the next process as soon as this one answers /health/serving 200.
  publishServingStateSoon('boot complete');
  // #14533 round 3: with slots, a relay consumer that did not start here (its
  // start failed, or Redis was down) or later loses its shard is restarted
  // with backoff. /health/serving does not wait for it. No slots: a no-op.
  if (!shutdownInProgress) startAgentCommandRelayRecovery({
    slotsConfigured: breezeApiSlots().length > 0,
    relayRole: breezeRole() !== 'worker',
    shuttingDown: () => shutdownInProgress,
    redisAvailable: async () => {
      const client = getRedis();
      if (!client) return false;
      try {
        await client.ping();
        return true;
      } catch {
        return false;
      }
    },
  });

  // #11004: build the static AI tool surface (~340 Zod tool declarations, their
  // registry metadata and one throwaway SDK MCP server) now, so the first AI
  // chat message after a restart does not pay for it on the request path. CPU
  // only, no I/O.
  try {
    const warmed = warmBreezeToolSurface();
    console.log(`[startup] AI tool surface warmed: ${warmed.tools} chat tools in ${warmed.ms}ms`);
  } catch (error) {
    // The template is not cached on failure, so every AI session retries the
    // same build — and a deterministic failure (e.g. a tool with no registry
    // description) fails each one until it is fixed.
    console.error('[startup] AI tool surface warm-up failed; AI chat sessions will retry the build and fail the same way until this is fixed:', error);
    captureException(error instanceof Error ? error : new Error(String(error)));
  }

  // Periodically retry failed audit writes. The in-process queue is bounded
  // (10k entries) and per-entry attempts are capped (3) with exponential
  // backoff, so a long DB outage degrades to Sentry-capture rather than
  // OOM. See `drainAuditRetryQueue` / `createAuditLogAsync` in
  // `services/auditService.ts`.
  auditRetryInterval = setInterval(() => {
    void drainAuditRetryQueue().catch((err) => {
      console.error('[audit-retry] drain failed:', err);
    });
  }, 30_000);
  // Don't keep the event loop alive just for this timer.
  auditRetryInterval.unref?.();

  installSignalHandlers();

  // Rewrites the org-access policies of a fixed list of tables so they
  // evaluate the caller's tenant context once per statement. Detached and
  // last: the API is already serving, and the pass can leave tables
  // unconverted but never fails or delays the boot (its promise never
  // rejects). DB_POLICY_STATEMENT_CONTEXT_DISABLED turns it off. The
  // try/catch keeps a synchronous throw from ever rejecting bootstrap().
  // Not when a stop came during the start (#15349): installSignalHandlers() has
  // then begun the shutdown, which found no pass to stop.
  if (!shutdownInProgress) try {
    policyPredicatePass = startPolicyPredicatePass();
    void policyPredicatePass.done.catch(() => {});
  } catch (error) {
    try {
      console.warn('[policy-predicates] failed {"stage":"start"}', error);
      captureException(new Error('start-up policy pass failed at stage start'), undefined, { policy_pass_stage: 'start' });
    } catch {
      // Logging or reporting must not reject bootstrap() either.
    }
  }
}

if (!process.env.VITEST) {
  void bootstrap().catch((error) => {
    console.error('[CRITICAL] API startup failed:', error);
    process.exit(1);
  });
}
