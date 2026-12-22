/**
 * Agent tool grants (#13236 W2) — the picker's selection rules, shared by the
 * web capability picker (`apps/web/src/components/settings/aiAgents/capabilityModel.ts`
 * re-exports the four selection helpers unchanged) and the API agents list
 * (`apps/api/src/services/aiAgents/toolGrantReview.ts`), so the drawer's
 * "N ungranted operations to review" row and the list badge are computed by
 * one implementation.
 *
 * None of this decides authority. `ai_agents.tool_allowlist` is the agent's
 * grant and is read by the guardrail through `isToolAllowlisted`; the helpers
 * here only describe a stored list against the catalog for display.
 */
import type { AgentCeilingDto, AgentToolCatalogDto } from '../types/aiAgents';

export type UnrecognisedReason = 'unknown_tool' | 'unreachable_tool' | 'bare_multi_op' | 'read_only';

/**
 * Per-organization manual flows join the web catalog as `flow__<slug>` tools.
 * They are outside the chosen-in-full and ungranted rules: the API catalog
 * never lists them, and a newly enabled flow is not catalog growth.
 */
const FLOW_TOOL_PREFIX = 'flow__';

type CatalogTool = AgentToolCatalogDto['tools'][number];

const mutating = (tool: CatalogTool) => tool.operations.filter((op) => !op.readOnly);

export function entriesToSelection(
  entries: string[],
  catalog: AgentToolCatalogDto
): { selected: Set<string>; unrecognised: { entry: string; reason: UnrecognisedReason }[] } {
  const byName = new Map(catalog.tools.map((t) => [t.name, t]));
  const opsByKey = new Map(catalog.tools.flatMap((t) => t.operations.map((op) => [op.key, op] as const)));
  const unreachable = new Set(catalog.unreachableTools);
  const selected = new Set<string>();
  const unrecognised: { entry: string; reason: UnrecognisedReason }[] = [];
  for (const entry of entries) {
    const colon = entry.indexOf(':');
    const toolName = colon === -1 ? entry : entry.slice(0, colon);
    const tool = byName.get(toolName);
    if (!tool) {
      unrecognised.push({ entry, reason: unreachable.has(toolName) ? 'unreachable_tool' : 'unknown_tool' });
      continue;
    }
    if (colon === -1) {
      const ops = mutating(tool);
      if (ops.length === 0) {
        // Every operation on this tool is read-only: always available to the
        // agent regardless of selection, so a bare entry naming it has no
        // effect. Neither `bare_multi_op` (there is nothing to expand into)
        // nor silent acceptance/drop is correct here.
        unrecognised.push({ entry, reason: 'read_only' });
        continue;
      }
      if (ops.length === 1 && ops[0] && ops[0].action === null) {
        selected.add(ops[0].key);
        continue;
      }
      for (const op of ops) selected.add(op.key);
      unrecognised.push({ entry, reason: 'bare_multi_op' });
      continue;
    }
    const op = opsByKey.get(entry);
    if (!op) {
      unrecognised.push({ entry, reason: unreachable.has(toolName) ? 'unreachable_tool' : 'unknown_tool' });
    } else if (op.readOnly) {
      // A scoped key naming a read-only operation: same "always available,
      // no effect" case as the bare-entry branch above, just addressed by
      // action instead of by tool.
      unrecognised.push({ entry, reason: 'read_only' });
    } else {
      selected.add(entry);
    }
  }
  return { selected, unrecognised };
}

export function selectionToEntries(selected: Set<string>, catalog: AgentToolCatalogDto): string[] {
  const order = catalog.tools.flatMap((t) => t.operations.map((op) => op.key));
  return order.filter((key) => selected.has(key));
}

export function capabilityState(
  capabilityId: string,
  selected: Set<string>,
  catalog: AgentToolCatalogDto,
  ceiling: AgentCeilingDto | null = null,
  /** Restrict the tri-state to these operation keys — the picker passes the
   *  operations a search left visible, so the header checkbox and its
   *  "N of M" count never describe rows the operator cannot see. */
  onlyKeys: ReadonlySet<string> | null = null
): { checked: 'all' | 'some' | 'none'; selectedCount: number; totalCount: number } {
  const ops = catalog.tools
    .filter((t) => t.capability === capabilityId)
    .flatMap(mutating)
    .filter((op) => onlyKeys === null || onlyKeys.has(op.key));
  const opsInCeiling = ops.filter((op) => isWithinCeiling(op.key, ceiling));
  const totalCount = opsInCeiling.length;
  // Counted over ALL mutating ops, not just the in-ceiling ones: a stale
  // grant outside the ceiling is still a real selection, so it must not be
  // erased from the count — otherwise a capability that is fully selected
  // in-ceiling PLUS a stale out-of-ceiling extra would misreport 'all'
  // instead of 'some', and a capability with ONLY a stale out-of-ceiling
  // selection would misreport 'none' instead of 'some'.
  const selectedCount = ops.filter((op) => selected.has(op.key)).length;
  const allInCeilingSelected = opsInCeiling.every((op) => selected.has(op.key));
  const checked =
    selectedCount === 0 ? 'none' : selectedCount === totalCount && allInCeilingSelected ? 'all' : 'some';
  return { checked, selectedCount, totalCount };
}

export function isWithinCeiling(opKey: string, ceiling: AgentCeilingDto | null): boolean {
  if (!ceiling) return true;
  const colon = opKey.indexOf(':');
  const tool = colon === -1 ? opKey : opKey.slice(0, colon);
  return ceiling.toolAllowlist.includes(opKey) || ceiling.toolAllowlist.includes(tool);
}

/** The catalog without per-organization `flow__` tools (see `FLOW_TOOL_PREFIX`). */
function withoutFlows(catalog: AgentToolCatalogDto): AgentToolCatalogDto {
  return { ...catalog, tools: catalog.tools.filter((t) => !t.name.startsWith(FLOW_TOOL_PREFIX)) };
}

/**
 * The capability ids a stored list holds in full: every in-ceiling, non-flow
 * mutating operation is held (a bare tool entry holds every action), judged
 * with no search filter, and no out-of-ceiling operation is held
 * (`capabilityState(...).checked === 'all'`). Sorted.
 */
export function chosenCapabilities(
  entries: string[],
  catalog: AgentToolCatalogDto,
  ceiling: AgentCeilingDto | null
): string[] {
  const base = withoutFlows(catalog);
  const { selected } = entriesToSelection(entries, base);
  const ids = new Set(base.tools.map((t) => t.capability));
  return [...ids].filter((id) => capabilityState(id, selected, base, ceiling).checked === 'all').sort();
}

/**
 * For each chosen capability id, its in-ceiling, non-flow mutating operation
 * keys that `entries` does not hold, in catalog order. Capabilities with none
 * (and ids the catalog does not know) are omitted. "Hold" means the entry is
 * the operation key or its bare tool name.
 */
export function ungrantedOperationsByCapability(
  chosen: readonly string[],
  entries: string[],
  catalog: AgentToolCatalogDto,
  ceiling: AgentCeilingDto | null
): Record<string, string[]> {
  const base = withoutFlows(catalog);
  const { selected } = entriesToSelection(entries, base);
  const wanted = new Set(chosen);
  const out: Record<string, string[]> = {};
  for (const tool of base.tools) {
    if (!wanted.has(tool.capability)) continue;
    for (const op of mutating(tool)) {
      if (selected.has(op.key) || !isWithinCeiling(op.key, ceiling)) continue;
      (out[tool.capability] ??= []).push(op.key);
    }
  }
  return out;
}
