/**
 * The production `ToolProfileCatalog` (#11398): every tool name each profiled
 * surface declares, and a registry tool's domain. Built from the tool
 * registries themselves, so a custom allow-list is validated against what the
 * surfaces really register.
 *
 * Imported by the /ai/models routes only. The registries pull in the tool
 * handler graph, which must stay out of the worker's import closure
 * (workerEntrypointClosure.contract.test.ts); `toolSettingsWrite.ts` and
 * `registryView.ts` take the catalog as a parameter for that reason.
 */
import { TOOL_TIERS, chatToolDomain } from '../aiAgentSdkTools';
import { isToolMaturityHidden, toolMaturityGateKey } from '../aiToolEnvGates';
import { CLIENT_TOOL_REGISTRIES } from '../clientAiTools';
import { SCRIPT_BUILDER_TOOL_TIERS } from '../scriptBuilderTools';
import type { ToolProfileCatalog } from './toolSettingsWrite';
import type { ProfiledSurface } from './toolProfiles';

/** Rebuilt whenever `toolMaturityGateKey()` changes (preview list or test index). */
let cached: { gateKey: string; catalog: ToolProfileCatalog } | null = null;

export function breezeToolProfileCatalog(): ToolProfileCatalog {
  const gateKey = toolMaturityGateKey();
  if (cached?.gateKey === gateKey) return cached.catalog;
  // Chat, the helper and AI agents all register the Breeze registry (the
  // helper a per-level subset of it; its profiles have no floors). A
  // maturity-hidden feature's tools are left out, so a custom allow-list naming
  // one is refused exactly like an unknown name and the profile DTO's base set
  // never lists it (no existence oracle).
  const registry: ReadonlySet<string> = new Set(Object.keys(TOOL_TIERS).filter((name) => !isToolMaturityHidden(name)));
  const scriptBuilder: ReadonlySet<string> = new Set(Object.keys(SCRIPT_BUILDER_TOOL_TIERS));
  const office: ReadonlySet<string> = new Set(Object.values(CLIENT_TOOL_REGISTRIES).flatMap((r) => Object.keys(r)));
  const bySurface: Readonly<Record<ProfiledSurface, ReadonlySet<string>>> = {
    chat: registry, helper: registry, ai_agents: registry, script_builder: scriptBuilder, office_chat: office,
  };
  const catalog: ToolProfileCatalog = { surfaceNames: (surface) => bySurface[surface], domainOf: chatToolDomain };
  cached = { gateKey, catalog };
  return catalog;
}
