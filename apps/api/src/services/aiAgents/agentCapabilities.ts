/**
 * The picker's capability groups, as pure data with no imports, so writers
 * that only need the ids (`agentService.ts` validating the picker's
 * chosen-capability record, agent tool grants W2 #13236) do not pull in the
 * whole tool catalog. Re-exported unchanged from `agentToolCatalog.ts`, which
 * owns tool placement (contract test: agentToolCatalog.contract.test.ts).
 */

export type AgentCapabilityId =
  | 'alerts_monitoring' | 'services_startup' | 'files_disk' | 'scripts_commands' | 'tickets'
  | 'patching_software' | 'security_response' | 'backup_recovery' | 'config_policies' | 'network'
  | 'remote_access' | 'endpoint_agent' | 'automations_reports' | 'business' | 'tenancy'
  | 'author_scripts' | 'workspace';

export const AGENT_CAPABILITIES: readonly { id: AgentCapabilityId; tone: 'standard' | 'high' }[] = [
  { id: 'alerts_monitoring', tone: 'standard' },
  { id: 'services_startup', tone: 'standard' },
  { id: 'files_disk', tone: 'standard' },
  { id: 'scripts_commands', tone: 'standard' },
  // 'high' tone: authoring novel code is a qualitatively different grant from
  // running a reviewed library script, and the picker must say so.
  { id: 'author_scripts', tone: 'high' },
  { id: 'tickets', tone: 'standard' },
  { id: 'patching_software', tone: 'standard' },
  { id: 'security_response', tone: 'high' },
  { id: 'backup_recovery', tone: 'high' },
  { id: 'config_policies', tone: 'standard' },
  { id: 'network', tone: 'standard' },
  { id: 'remote_access', tone: 'standard' },
  { id: 'endpoint_agent', tone: 'standard' },
  { id: 'automations_reports', tone: 'standard' },
  { id: 'business', tone: 'standard' },
  { id: 'tenancy', tone: 'high' },
  // W04 adds the `workspace_*` tools under this same capability — whichever
  // wave lands first adds it, the second finds it already present.
  { id: 'workspace', tone: 'standard' },
];
