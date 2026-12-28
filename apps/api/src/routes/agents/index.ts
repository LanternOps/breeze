import { Hono } from 'hono';
import { agentAuthMiddleware } from '../../middleware/agentAuth';
import { requireAgentContext } from '../../middleware/requireAgentRole';
import { downloadRoutes } from './download';
import { enrollmentRoutes } from './enrollment';
import { isolationVerifyRoutes } from './isolationVerify';
import { heartbeatRoutes } from './heartbeat';
import { uninstallIntentRoutes } from './uninstallIntent';
import { assistCredentialRoutes } from './assistCredentials';
import { attestationRoutes } from './attestation';
import { commandsRoutes } from './commands';
import { pamObservationRoutes } from './pamObservations';
import { pamReconciliationRoutes } from './pamReconciliation';
import { pamElevationUnableRoutes } from './pamElevationUnable';
import { elevationWithdrawRoutes } from './elevationWithdraw';
import { agentSecurityRoutes } from './security';
import { agentYaraRuleSetRoutes } from './yaraRuleSets';
import { agentRecoveryKeysRoutes } from './recoveryKeys';
import { inventoryRoutes } from './inventory';
import { stateRoutes } from './state';
import { sessionsRoutes } from './sessions';
import { patchesRoutes } from './patches';
import { connectionsRoutes } from './connections';
import { eventLogsRoutes } from './eventlogs';
import { hardwareHealthRoutes } from './hardwareHealth';
import { oemUpdatesRoutes } from './oemUpdates';
import { timeStatusRoutes } from './timeStatus';
import { wakeStatusRoutes } from './wakeStatus';
import { workloadsRoutes } from './workloads';
import { logsRoutes } from './logs';
import { mtlsRoutes } from './mtls';
import { bootPerformanceRoutes } from './bootPerformance';
import { reliabilityRoutes } from './reliability';
import { changesRoutes } from './changes';
import { peripheralRoutes } from './peripherals';
import { tokenRoutes } from './token';
import { elevationRequestsRoutes } from './elevationRequests';
import { messageEventsRoutes } from './messageEvents';
import { processSampleRoutes } from './processSample';
import { unifiTelemetryRoutes } from './unifiTelemetry';
import { topologyAdjacencyRoutes } from './topologyAdjacency';
import { wingetBootstrapRoutes } from './wingetBootstrap';
import { agentStorageSessionRoutes } from './storageSessions';
import { rebindRoutes } from './rebind';
import { promptIdentityLogoRoutes } from './promptIdentityLogo';

export const agentRoutes = new Hono();

// Sub-paths under /:id/* that handle their own (user-JWT) auth and skip agent-token auth.
export const AGENT_AUTH_SKIP_ID_SEGMENTS = new Set([
  'enroll',
  'renew-cert',
  'quarantined',
  'org',
  'download',
]);
export const AGENT_AUTH_SKIP_EXACT_ID_SEGMENTS = new Set(['install.sh', 'install.ps1', 'uninstall.sh']);
// Routes of the exact shape /:id/<action> that authenticate themselves: user
// JWT (approve, deny), or the reattach confirm-only token (rebind-confirm,
// #8318 §6.4 — agent auth never matches that token, and the confirming
// install's own credentials are about to be retired).
export const AGENT_AUTH_SKIP_ACTIONS = new Set(['approve', 'deny', 'rebind-confirm']);

export function shouldSkipAgentAuth(path: string, id: string): boolean {
  if (AGENT_AUTH_SKIP_ID_SEGMENTS.has(id)) return true;
  const segments = path.split('/').filter(Boolean);
  const last = segments[segments.length - 1] ?? '';
  if (AGENT_AUTH_SKIP_EXACT_ID_SEGMENTS.has(id) && last === id) return true;
  const secondLast = segments[segments.length - 2] ?? '';
  // Only the EXACT shape .../<id>/<action> skips — never a deeper nested path.
  return secondLast === id && AGENT_AUTH_SKIP_ACTIONS.has(last);
}

agentRoutes.use('/:id/*', async (c, next) => {
  if (shouldSkipAgentAuth(c.req.path, c.req.param('id') ?? '')) return next();
  return agentAuthMiddleware(c, next);
});

// Mount static/public routes first
agentRoutes.route('/', downloadRoutes);

// Mount mTLS routes (special paths like /renew-cert, /quarantined, /org/*)
agentRoutes.route('/', mtlsRoutes);

// The reattach rebind routes (#8318 §6.3, §6.4). Mounted BEFORE the `:id/*`
// sub-apps: several of those register `use('*', requireAgentRole)`, which
// Hono applies to every later route under this router, and
// `/:id/rebind-confirm` carries no agent context (it authenticates with its
// confirm-only token, like approve/deny above with a user JWT). Phase 1
// checks the agent role itself.
agentRoutes.route('/', rebindRoutes);

// Mount enrollment
agentRoutes.route('/', enrollmentRoutes);

// Every route mounted below needs an authenticated agent. A request the skip
// above let through (a reserved first segment such as `enroll`) that no public
// route answered stops here, before any of them reads its body.
agentRoutes.use('/:id/*', requireAgentContext);

// Mount all `:id/*` routes
agentRoutes.route('/', heartbeatRoutes);
agentRoutes.route('/', uninstallIntentRoutes);
agentRoutes.route('/', assistCredentialRoutes);
agentRoutes.route('/', attestationRoutes);
agentRoutes.route('/', commandsRoutes);
agentRoutes.route('/', pamObservationRoutes);
agentRoutes.route('/', pamReconciliationRoutes);
agentRoutes.route('/', pamElevationUnableRoutes);
agentRoutes.route('/', elevationWithdrawRoutes);
agentRoutes.route('/', agentSecurityRoutes);
agentRoutes.route('/', agentYaraRuleSetRoutes);
agentRoutes.route('/', agentRecoveryKeysRoutes);
agentRoutes.route('/', inventoryRoutes);
agentRoutes.route('/', stateRoutes);
agentRoutes.route('/', sessionsRoutes);
agentRoutes.route('/', tokenRoutes);
agentRoutes.route('/', patchesRoutes);
agentRoutes.route('/', connectionsRoutes);
agentRoutes.route('/', eventLogsRoutes);
agentRoutes.route('/', hardwareHealthRoutes);
agentRoutes.route('/', oemUpdatesRoutes);
agentRoutes.route('/', timeStatusRoutes);
agentRoutes.route('/', wakeStatusRoutes);
agentRoutes.route('/', workloadsRoutes);
agentRoutes.route('/', logsRoutes);
agentRoutes.route('/', bootPerformanceRoutes);
agentRoutes.route('/', reliabilityRoutes);
agentRoutes.route('/', changesRoutes);
agentRoutes.route('/', peripheralRoutes);
agentRoutes.route('/', elevationRequestsRoutes);
agentRoutes.route('/', messageEventsRoutes);
agentRoutes.route('/', processSampleRoutes);
agentRoutes.route('/', unifiTelemetryRoutes);
agentRoutes.route('/', topologyAdjacencyRoutes);
agentRoutes.route('/', wingetBootstrapRoutes);
agentRoutes.route('/', agentStorageSessionRoutes);
// #10190 W03: the MSP logo for device prompts (read-only, self-managed context).
agentRoutes.route('/', promptIdentityLogoRoutes);

// This router has a wildcard main-agent role guard. Mount last so it cannot
// restrict watchdog command polling or other earlier credential routes.
agentRoutes.route('/', isolationVerifyRoutes);
