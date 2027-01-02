import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import { isDenied, useFlowLookup } from './flowLookups';

export interface FlowStepNames {
  scripts: ReadonlyMap<string, string>;
  /** With the organization that a channel belongs to; null for one of the MSP. */
  channels: ReadonlyMap<string, { name: string; orgId: string | null }>;
  /** The scripts were read: one without a name here is not among them. */
  scriptsRead: boolean;
}

/** The step kinds whose input names a library script by `scriptId`. */
export const SCRIPT_TOOLS: ReadonlySet<string> = new Set(['run_script_on_targets', 'run_script']);

/** A step that names one script beforehand: a value that the run fills in names none. */
export const namesOneScript = (step: { tool: string; input?: Record<string, unknown> }): boolean => {
  const id = step.input?.scriptId;
  return SCRIPT_TOOLS.has(step.tool) && typeof id === 'string' && id !== '' && !id.includes('{{');
};

export type BuiltinDisplayTool =
  | 'notify' | 'http_request' | 'ai'
  // W06 (#5221): the legacy-conversion built-ins.
  | 'run_script_on_targets' | 'resolve_targets' | 'create_alert';

const BUILTIN_DISPLAY_TOOLS: ReadonlySet<string> = new Set<BuiltinDisplayTool>([
  'notify', 'http_request', 'ai', 'run_script_on_targets', 'resolve_targets', 'create_alert',
]);

/** A tool that `step.builtin.*` has a word for. */
export function isBuiltinDisplayTool(tool: string): tool is BuiltinDisplayTool {
  return BUILTIN_DISPLAY_TOOLS.has(tool);
}

/** What a step does, in words. A tool of the catalog has none of its own: it keeps its name. */
export function flowStepKind(t: TFunction<'flows'>, tool: string): string {
  if (isBuiltinDisplayTool(tool)) return t(/* i18n-dynamic */ `flows:step.builtin.${tool}`);
  return tool === 'run_script' ? t('flows:flowEditor.form.actions.runScript') : tool;
}

function warnUnlessDenied(reason: unknown) {
  // A viewer without read access to the list falls back to ids by design.
  if (!isDenied(reason)) console.warn('[useFlowStepNames] showing ids; could not load names', reason);
}

const toMap = (rows: ReadonlyArray<{ id: string; name: string }>) => new Map(rows.map((r) => [r.id, r.name]));

/**
 * Script and notification-channel names for the ids a step list shows, from the lists shared across the
 * Flows pages. A list is requested only when a step references it; a failed load leaves ids (display-only).
 */
export function useFlowStepNames(steps: ReadonlyArray<{ tool: string }>): FlowStepNames {
  const scripts = useFlowLookup('scripts', steps.some((s) => SCRIPT_TOOLS.has(s.tool)), warnUnlessDenied);
  const channels = useFlowLookup('channels', steps.some((s) => s.tool === 'notify'), warnUnlessDenied);
  return useMemo(() => ({ scripts: toMap(scripts.rows), channels: new Map(channels.rows.map((r) => [r.id, { name: r.name, orgId: r.orgId ?? null }])), scriptsRead: scripts.loaded }), [scripts.rows, scripts.loaded, channels.rows]);
}
