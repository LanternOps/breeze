/**
 * Deployment-level kill switches for registered AI tools, for surfaces that
 * enumerate the tool registry directly rather than going through the chat
 * tool factories — Breeze's own MCP server (`routes/mcpServer.ts`) lists and
 * dispatches straight from `aiTools`, so a factory-only gate would leave a
 * disabled tool reachable there (Tool Catalog W03 quorum P3).
 *
 * A leaf module: env getters + name lists only, no import of the tool registry (`aiTools`).
 */
import type { HiddenFeatureKey } from '@breeze/shared';
import { AI_TOOL_FEATURE } from '@breeze/shared/featureOwnership';
import { flowsEnabled, wispEnabled } from '../config/env';
import { featureMaturityGateKey, isFeatureVisible } from './featureMaturity';
import { FLOW_TOOL_NAMES, isFlowToolName } from './flows/toolNames';

let aiToolFeatureIndex: ReadonlyMap<string, HiddenFeatureKey> = AI_TOOL_FEATURE;
let aiToolFeatureIndexGeneration = 0;

/**
 * Feature maturity only: true when `name` belongs to a hidden feature (per the ownership
 * manifests in `@breeze/shared/featureOwnership`) that BREEZE_PREVIEW_FEATURES does not list.
 */
export function isToolMaturityHidden(name: string): boolean {
  const feature = aiToolFeatureIndex.get(name);
  return feature !== undefined && !isFeatureVisible(feature);
}

/** The hidden feature that owns `name`, if any (visible or not). For server-side logs. */
export function toolMaturityFeature(name: string): HiddenFeatureKey | undefined {
  return aiToolFeatureIndex.get(name);
}

/**
 * Cache-key component for tool-surface template caches: changes whenever the set of
 * maturity-hidden tools can change (the preview list, or a test index swap).
 */
export function toolMaturityGateKey(): string {
  return `${aiToolFeatureIndexGeneration}:${featureMaturityGateKey()}`;
}

/** Test hook: replace the tool name → hidden feature index (null restores AI_TOOL_FEATURE). */
export function _setAiToolFeatureIndexForTest(index: ReadonlyMap<string, HiddenFeatureKey> | null): void {
  aiToolFeatureIndex = index ?? AI_TOOL_FEATURE;
  aiToolFeatureIndexGeneration += 1;
}

const FLOW_TOOLS: ReadonlySet<string> = new Set<string>(FLOW_TOOL_NAMES);

/** Wisp W03 memory tools (services/wisp/memoryTools.ts); dark unless wispEnabled(). */
export const WISP_MEMORY_TOOL_NAMES = ['recall', 'remember', 'confirm_memory', 'retract_memory'] as const;
const WISP_MEMORY_TOOLS: ReadonlySet<string> = new Set<string>(WISP_MEMORY_TOOL_NAMES);

/** Wisp W05a concern/watch tools (services/wisp/concernTools.ts); dark unless wispEnabled(). */
export const WISP_CONCERN_TOOL_NAMES = ['list_concerns', 'raise_concern', 'snooze_concern', 'resolve_concern', 'create_watch'] as const;
const WISP_CONCERN_TOOLS: ReadonlySet<string> = new Set<string>(WISP_CONCERN_TOOL_NAMES);

/** Wisp W08 thread-link chat tools (services/wisp/linkTools.ts); dark unless wispEnabled(). */
export const WISP_LINK_TOOL_NAMES = ['link_entity', 'list_links'] as const;
const WISP_LINK_TOOLS: ReadonlySet<string> = new Set<string>(WISP_LINK_TOOL_NAMES);

/** Wisp check-in timer chat tools (services/wisp/checkInTools.ts, #10991 W03); dark unless wispEnabled(). */
export const WISP_CHECK_IN_TOOL_NAMES = ['schedule_check_in', 'list_check_ins', 'cancel_check_in'] as const;
const WISP_CHECK_IN_TOOLS: ReadonlySet<string> = new Set<string>(WISP_CHECK_IN_TOOL_NAMES);

/** Wisp W07 specialist chat tool (services/aiToolsWisp.ts); dark unless wispEnabled(). The carrier is human-only and never listed. */
export const WISP_SPECIALIST_TOOL_NAMES = ['launch_specialist'] as const;
const WISP_SPECIALIST_TOOLS: ReadonlySet<string> = new Set<string>(WISP_SPECIALIST_TOOL_NAMES);

/** True when `name` is a registered tool that this deployment has switched off. */
export function isToolEnvGatedOff(name: string): boolean {
  // Feature maturity first: a hidden feature's tool is off whatever its own switch says. The
  // checks below still apply when the feature is previewed (preview lifts maturity only).
  if (isToolMaturityHidden(name)) return true;
  // W5 PR C (#5220): flow tools (`flow__<slug>`) are dynamic, never registered,
  // and dark with the rest of flows.
  if (FLOW_TOOLS.has(name) || isFlowToolName(name)) return !flowsEnabled();
  if (WISP_MEMORY_TOOLS.has(name) || WISP_CONCERN_TOOLS.has(name) || WISP_SPECIALIST_TOOLS.has(name) || WISP_LINK_TOOLS.has(name) || WISP_CHECK_IN_TOOLS.has(name)) return !wispEnabled();
  return false;
}
