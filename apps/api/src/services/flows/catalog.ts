/**
 * Tool Catalog W03 (#5218) — the tools a flow OWNER's steps may name.
 *
 * Three sources, resolved in this order by the validator:
 *  - built-ins (`FLOW_BUILTIN_STEPS`, shared) — never in `aiTools`, so chat,
 *    MCP and the prompt index never see them;
 *  - tenant tools of the owner (`resolveTenantToolsForOwner`);
 *  - core tools a headless principal could reach. A flow runs unattended, so
 *    its principal is agent-like (spec §6.5 D4): human-only, secret-bearing,
 *    session-only (M365/Google), denied-read and blocked tools are not
 *    flow-eligible — `listAgentReachableTools()` already applies exactly that
 *    deny set — and neither are the flow tools themselves.
 */
import type { ValidateFunction } from 'ajv';
import { FLOW_BUILTIN_STEPS, type FlowBuiltinName } from '@breeze/shared';
import { aiTools } from '../aiTools';
import { listAgentReachableTools } from '../aiAgents/agentToolCatalog';
import {
  compileTenantInputSchema,
  resolveTenantToolsForOwner,
  type TenantToolDescriptor,
  type ToolOwnerRef,
} from '../toolSources/resolver';
import { FLOW_TOOL_NAMES } from './toolNames';
import { isToolMaturityHidden } from '../aiToolEnvGates';

export type FlowCatalogEntry =
  | { source: 'core'; name: string; deviceArgs: readonly string[] }
  | { source: 'tenant'; name: string; descriptor: TenantToolDescriptor; validate: ValidateFunction }
  | { source: 'builtin'; name: FlowBuiltinName };

/** An owner's flow catalog: step tool name → what it resolves to. */
export type FlowCatalog = Map<string, FlowCatalogEntry>;

/**
 * Core tools that are agent-reachable but never flow-eligible:
 *  - the flow authoring tools — a flow never drafts or reads flows;
 *  - Wisp W03's `remember` / `recall` — agent-reachable (a grant-bearing
 *    assessment run needs `recall`), but a flow step never carries a Wisp
 *    grant (`AuthContext.wispGrant`), so in a flow they would always answer
 *    `wisp_grant_required`. A flows-only exclusion: the never-agent deny set
 *    in aiGuardrails.ts is deliberately untouched. `confirm_memory` /
 *    `retract_memory` are human-only, so already unreachable;
 *  - Wisp W05a's concern chat tools (`list_concerns`, `raise_concern`,
 *    `snooze_concern`, `resolve_concern`, `create_watch`) — the same rule:
 *    each refuses without `auth.wispGrant`. Named here before W05a lands so
 *    the exclusion holds whichever PR merges first;
 *  - Wisp W08's thread-link chat tools (`link_entity`, `list_links`) — the
 *    same rule: each refuses without `auth.wispGrant`;
 *  - the Wisp check-in chat tools (`schedule_check_in`, `list_check_ins`,
 *    `cancel_check_in`, #10991 W03) — the same rule.
 */
export const FLOW_EXCLUDED_CORE_TOOLS: ReadonlySet<string> = new Set<string>([
  ...FLOW_TOOL_NAMES,
  'remember', 'recall',
  'list_concerns', 'raise_concern', 'snooze_concern', 'resolve_concern', 'create_watch',
  'link_entity', 'list_links',
  'schedule_check_in', 'list_check_ins', 'cancel_check_in',
]);

/**
 * Core input fields that name an owned asset other than a device, keyed by
 * tool. Rule 6 checks every literal value against the flow owner. Pinned by
 * referenceFields.contract.test.ts: a flow-eligible tool gaining a new
 * id-typed input forces a classification decision here.
 */
export const FLOW_OWNED_REFERENCE_FIELDS: Readonly<Record<string, Readonly<Record<string, 'script' | 'device_group'>>>> = {
  run_script: { scriptId: 'script', groupId: 'device_group' },
};

/**
 * Registered in the core tool registry at all (flow-eligible or not). A hidden feature's tool
 * reads as unregistered, so the validator answers `tool_not_found` like executeTool does.
 */
export function isRegisteredCoreTool(name: string): boolean {
  return aiTools.has(name) && !isToolMaturityHidden(name);
}

/** Core tools a flow step may name. Computed at call time (the registry is a live map). */
export function listFlowEligibleCoreTools(): string[] {
  return listAgentReachableTools().filter((name) => !FLOW_EXCLUDED_CORE_TOOLS.has(name));
}

export async function loadFlowCatalog(owner: ToolOwnerRef): Promise<FlowCatalog> {
  const catalog: FlowCatalog = new Map();
  // W5 PR B (#5220): every shared built-in is in the catalog. Built-ins are
  // authorized by rule 7 (FLOW_BUILTIN_PERMISSIONS), revalidated at run time
  // and parked at Tier 3 like any other step (plan Decision 12).
  for (const name of Object.keys(FLOW_BUILTIN_STEPS) as FlowBuiltinName[]) {
    catalog.set(name, { source: 'builtin', name });
  }
  for (const name of listFlowEligibleCoreTools()) {
    if (catalog.has(name)) continue;
    catalog.set(name, { source: 'core', name, deviceArgs: aiTools.get(name)?.deviceArgs ?? [] });
  }
  for (const descriptor of await resolveTenantToolsForOwner(owner)) {
    // The descriptor's flattened validate() loses paths; recompile for
    // structured errors with the resolver's own Ajv options.
    const validate = compileTenantInputSchema(descriptor.inputSchema);
    if (!validate) continue;
    catalog.set(descriptor.qualifiedName, { source: 'tenant', name: descriptor.qualifiedName, descriptor, validate });
  }
  return catalog;
}
