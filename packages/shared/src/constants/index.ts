export * from './errorCodes';
// Partner service principal scope registry + task-named presets (#8173), shared
// by the API validation layer and the web create dialog so they cannot drift.
export * from './partnerServicePrincipalScopes';
// Permission registry (resource:action grants) + derived literal-union types.
export * from './permissions';

// Canonical configuration-policy feature types (single source of truth shared
// by api, agent helpers, and the web layer). See ./configFeatureTypes.ts (#2004).
export * from './configFeatureTypes';

// Event types a policy automation (and the AI tool that authors one) may offer;
// published-only, contract-tested against the API publishers (#12710).
export * from './policyAutomationEventTypes';

// Canonical in-app notification types shared by API filters and web UI.
export * from './notificationTypes';

// Agent file-transfer caps mirrored from the Go agent, so the web layer can
// pre-flight a transfer instead of learning the limit from a failed round trip.
export * from './agentFileTransfer';
// HP CMSL licence identifier — the thing a warranty feature link's recorded
// consent is compared against (#5511 D2). Leaf module, no imports.
export * from './hpCmsl';

// Google Workspace DWD OAuth scopes, shared by the API and the web integration
// page so the list an admin authorizes cannot drift. Leaf module, no imports.
export * from './googleDwdScopes';

// Fix memory (AI Suggested Fixes W1): proof rule, outcome states, origins,
// alert resolution reasons. Leaf module, no imports.
export * from './fixMemory';

// The reason an approval decide's expiry answer names when the request's
// target was removed. Leaf module, no imports.
export * from './approvalDecideRefusals';

// The refusal codes of a change that hands devices to another configuration
// policy. Leaf module, no imports.
export * from './policyHandoverRefusals';

// Shared AI connection kind lists for registry and gateway dispatch.
export * from './aiConnectionKinds';

// Why an automation run was recorded as skipped (#9900 A1a): the API run
// writers and the web run history both import it. Leaf module, no imports.
export * from './automationRunSkipReasons';
export * from './automationRunTriggers';

// Backup recovery-readiness score bands shared by the API summary/alerts and
// the web readiness views. Leaf module, no imports.
export * from './backupReadiness';

// AI budget platform defaults: the single owner the API merge, the web and the
// partner settings catalog all import. Leaf module, no imports.
export * from './aiBudgetDefaults';

// AI chat session lifetime (#11430): the API's expiry rule and the web's resume
// check both import it. Leaf module, no imports.
export * from './aiSessionLimits';

// Limits on the start, end and length of a time entry, for the API, the
// validators and the web form. Leaf module, no imports.
export * from './timeEntryLimits';

// OS Types
export const OS_TYPES = ['windows', 'macos', 'linux'] as const;

// Device Status
export const DEVICE_STATUSES = ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'] as const;

// Alert Severities
export const ALERT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;

// Alert Statuses
export const ALERT_STATUSES = ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'] as const;

// Script Languages
export const SCRIPT_LANGUAGES = ['powershell', 'bash', 'python', 'cmd'] as const;

// Script Run As
export const SCRIPT_RUN_AS = ['system', 'user', 'elevated'] as const;

// Execution Statuses — canonical source is ../types (EXECUTION_STATUSES), which
// also carries the transient 'cancelling' state (#3525). Re-exported here so
// existing `from '../constants'` imports keep working.
export { EXECUTION_STATUSES } from '../types';

// Role Scopes
export const ROLE_SCOPES = ['system', 'partner', 'organization'] as const;

// User Statuses
export const USER_STATUSES = ['active', 'invited', 'disabled'] as const;

// Notification Channel Types
export const NOTIFICATION_CHANNEL_TYPES = ['email', 'slack', 'teams', 'webhook', 'pagerduty', 'sms', 'pushover'] as const;

// Audit Actor Types — the runtime source for the `actor_type` Postgres enum,
// the shared `ActorType` union, the audit query validator, the AI tool schemas
// and the OpenAPI spec. 'agent' is the Go device agent; 'ai_agent' is the
// autonomous AI agent principal.
//
// Widen HERE and nowhere else. Type positions pick the new value up for free;
// the two runtime surfaces that cannot (the Drizzle `pgEnum` and the OpenAPI
// JSON) are pinned by apps/api/src/db/schema/audit.enums.test.ts. A new value
// still needs a migration (`ALTER TYPE ... ADD VALUE`) — the Postgres type is
// authored by hand-written SQL and is NOT derived from this array (#3908).
export const ACTOR_TYPES = ['user', 'api_key', 'agent', 'system', 'ai_agent'] as const;

// Audit Results — same contract as ACTOR_TYPES above, for the `audit_result`
// Postgres enum. 'dispatched' is the neutral outcome for commands audited at
// enqueue time, before the agent has reported back — see commandQueue.ts and
// issue #4225. It must never be conflated with 'success': the dispatch-time
// audit row cannot yet know whether the command actually succeeded.
export const AUDIT_RESULTS = ['success', 'failure', 'denied', 'dispatched'] as const;

// Remote Session Types
export const REMOTE_SESSION_TYPES = ['terminal', 'desktop', 'file_transfer'] as const;

// Partner Plans
export const PARTNER_PLANS = ['free', 'starter', 'community', 'pro', 'enterprise', 'unlimited'] as const;

// Built-in Permissions
export const PERMISSIONS = {
  DEVICES: {
    READ: 'devices:read',
    WRITE: 'devices:write',
    DELETE: 'devices:delete',
    EXECUTE: 'devices:execute'
  },
  SCRIPTS: {
    READ: 'scripts:read',
    WRITE: 'scripts:write',
    DELETE: 'scripts:delete',
    EXECUTE: 'scripts:execute'
  },
  ALERTS: {
    READ: 'alerts:read',
    WRITE: 'alerts:write',
    ACKNOWLEDGE: 'alerts:acknowledge',
    RESOLVE: 'alerts:resolve'
  },
  AUTOMATIONS: {
    READ: 'automations:read',
    WRITE: 'automations:write',
    DELETE: 'automations:delete',
    EXECUTE: 'automations:execute'
  },
  USERS: {
    READ: 'users:read',
    WRITE: 'users:write',
    DELETE: 'users:delete',
    ADMIN: 'users:admin'
  },
  ORGS: {
    READ: 'orgs:read',
    WRITE: 'orgs:write',
    DELETE: 'orgs:delete',
    ADMIN: 'orgs:admin'
  },
  AUDIT: {
    READ: 'audit:read',
    EXPORT: 'audit:export'
  },
  REMOTE: {
    TERMINAL: 'remote:terminal',
    DESKTOP: 'remote:desktop',
    FILE_TRANSFER: 'remote:file_transfer'
  }
} as const;

// Default heartbeat interval (seconds)
export const DEFAULT_HEARTBEAT_INTERVAL = 60;

// Default metrics collection interval (seconds)
export const DEFAULT_METRICS_INTERVAL = 30;

// Default script timeout (seconds)
export const DEFAULT_SCRIPT_TIMEOUT = 300;

// Default alert cooldown (minutes)
export const DEFAULT_ALERT_COOLDOWN = 15;

// Default policy check interval (minutes)
export const DEFAULT_POLICY_CHECK_INTERVAL = 60;

// Pagination defaults
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

// Max ids accepted by a single bulk billing action (quotes/invoices/contracts).
// Each id runs sequentially in its own short transaction, so this bounds both
// request latency and connection-pool pressure. Shared by the Zod request
// schemas (server enforcement) and the web bulk runners (client-side guard +
// friendly message) so the two can never drift.
export const BULK_ID_LIMIT = 50;

// Hard cap on one AI-agent approvals batch decide (services/approvals/
// batchDecide.ts's `BATCH_MAX`, which re-exports this). Matches the inbox
// page size, so "select everything on this page" is always expressible in
// one call. Shared by the server's enforcement (`loadHomogeneousBatch`
// 422s `batch_too_large` past it) and the web inbox's client-side guard
// (#4460) so the two can never drift — the group tap is refused inline
// instead of round-tripping to learn the cap the hard way.
export const APPROVAL_BATCH_MAX = 50;

// Session timeouts
export const ACCESS_TOKEN_EXPIRY = '15m';
export const REFRESH_TOKEN_EXPIRY = '7d';
export const SESSION_EXPIRY_HOURS = 24;

// Ticket comment attachments (W08 #3902)
export * from './ticketAttachments';

// Hardware & RAID monitoring (W01 #6856)
export * from './hardwareHealth';
export * from './timeSync';
export * from './workloads';

// Software-install time budgets, mirrored from the Go agent (#3578)
export * from './softwareInstallTimeouts';

// AI model registry W01 (#7599): AI surfaces and roles. Leaf module.
export * from './aiSurfaces';

// Alert lifecycle cooldown fallback
export * from './alertLifecycle';
// OAuth authorization-server error page reasons (#9938), shared by the API
// renderError hook and the web /oauth/consent/error page. Leaf module, no imports.
export * from './oauthErrorPage';
// DR plan group step types + case-insensitive normaliser, shared by the plan
// editor and the execution dispatcher (#11856). Leaf module, no imports.
export * from './drStepTypes';
// Headers the portal adds to its server-side API calls so the API can charge
// them to the end client's address. Leaf module, no imports.
export * from './ssrClientHeaders';
export * from './deviceListColumns';
export * from './deviceListLimits';
export * from './deviceListSecurityStatus';
export * from './deviceBulkActions';

// Per-request device cap of the device group membership routes. Leaf module.
export * from './groupMembership';
export * from './channelTemplatePlaceholders';

// Software removal from the Software inventory page.
export * from './softwareRemoval';
// Software policy timing the compliance worker and the policy editor share (#14840).
export * from './softwarePolicy';

// Multi-select bulk action caps (#7947)
export * from './bulkActionCaps';

// Line limit of the audit export, shared by the API and the Audit Trail page.
export * from './auditExport';
