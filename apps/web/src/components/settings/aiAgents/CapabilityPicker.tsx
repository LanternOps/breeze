import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  AI_AGENT_TOOL_ALLOWLIST_MAX,
  chosenCapabilities as chosenInFull,
  ungrantedOperationsByCapability,
  type AgentCeilingDto,
  type AgentToolCatalogDto,
  type AiAgentKind,
} from '@breeze/shared';
import { badgeClass } from '../../aiAgents/statusBadge';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { resolvedFormattingLocale } from '@/lib/i18n/format';
import {
  capabilityState,
  entriesToSelection,
  isWithinCeiling,
  outcomeFor,
  selectionToEntries,
  summarise,
  unattendedBlockedBy,
  type AgentModeLike,
} from './capabilityModel';
import OperationRow from './OperationRow';
import type { AgentCeilingState } from './useAgentToolCatalog';
import {
  catalogActionLabel,
  catalogCapabilityDescription,
  catalogCapabilityLabel,
  catalogToolLabel,
} from './catalogLabels';

export interface CapabilityPickerProps {
  catalog: AgentToolCatalogDto;
  /** null when the row has no partner-wide ceiling to respect (partner-owned rows, or the ceiling fetch is off for this draft). */
  ceiling: AgentCeilingDto | null;
  kind: AiAgentKind;
  mode: AgentModeLike;
  entries: string[];
  onChange: (entries: string[]) => void;
  /** Seeds the initially-uncontrolled "Show tool names" switch; the switch always manages its own state after mount. */
  showToolNames?: boolean;
  /** `actAssets.scriptIds.length` of the row being edited. Defaults to 0 —
   *  the guided create flow cannot authorize scripts — which keeps a
   *  script-gated `run_script` shown as the approval request the run loop
   *  would actually produce, not an unattended run it never would (#5048 QA). */
  authorizedScriptCount?: number;
  /**
   * #13236 W2: the capability ids the operator chose in full (the agent's
   * `toolCapabilitiesChosen`, as the draft holds it). The picker keeps this
   * set live: after a commit that goes through, each capability the commit
   * touched is judged again over the whole capability (no search filter,
   * in-ceiling, `flow__` tools excluded): made "all" adds it, an unticked
   * operation or header removes it. **Stop tracking** on a review row removes
   * it without changing the grant. Every change is reported through
   * `onChosenChange`; it never grants anything.
   */
  chosenCapabilities?: string[];
  onChosenChange?: (next: string[]) => void;
  /** The ceiling question, from `useAgentToolCatalog`. The review row shows
   *  only once it is settled: `not_applicable` (a partner draft) or
   *  `resolved` with a real ceiling. Defaults to `loading`, so a caller that
   *  does not say shows no review row. */
  ceilingState?: AgentCeilingState;
  /** False for a person who may only look: opening and searching still work. */
  mayChange?: boolean;
}

const NO_CHOSEN: string[] = [];
const FLOW_TOOL_PREFIX = 'flow__';

/** `manage_services:restart` -> `manage_services-restart`, safe to splice into a data-testid/DOM id. */
function idSafe(key: string): string {
  return key.replace(/[^A-Za-z0-9_-]+/g, '-');
}

/** `refused.origin` for the recommended-preset button; never a capability id (ids are snake_case). */
const RECOMMENDED_ORIGIN = 'recommended-preset';

/** Capabilities touched by `kind`'s recommended preset — these are shown first, un-collapsed. */
function presetCapabilityIds(catalog: AgentToolCatalogDto, kind: AiAgentKind): Set<string> {
  const preset = catalog.presets[kind] ?? [];
  const byName = new Map(catalog.tools.map((tool) => [tool.name, tool]));
  const ids = new Set<string>();
  for (const entry of preset) {
    const toolName = entry.includes(':') ? entry.slice(0, entry.indexOf(':')) : entry;
    const tool = byName.get(toolName);
    if (tool) ids.add(tool.capability);
  }
  return ids;
}

/**
 * Replaces the free-text tool-allowlist textarea (spec §4.5). Fetches nothing
 * itself — the caller wires `useAgentToolCatalog` and passes the catalog and
 * ceiling down — so this stays a pure, controlled selection view: `entries`
 * in, `onChange(entries)` out, every time.
 */
export default function CapabilityPicker({
  catalog,
  ceiling,
  kind,
  mode,
  entries,
  onChange,
  showToolNames,
  authorizedScriptCount = 0,
  chosenCapabilities = NO_CHOSEN,
  onChosenChange,
  ceilingState = 'loading',
  mayChange = true,
}: CapabilityPickerProps) {
  const { t } = useTranslation('settings');
  const [search, setSearch] = useState('');
  const outcomeContext = useMemo(() => ({ authorizedScriptCount }), [authorizedScriptCount]);
  // Uncontrolled: `showToolNames` only seeds the initial value. There is no
  // callback prop to report changes back up, by design — this is a per-viewer
  // display preference, not part of the persisted selection.
  const [showNames, setShowNames] = useState(showToolNames ?? false);
  const touchedIds = useMemo(() => presetCapabilityIds(catalog, kind), [catalog, kind]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(touchedIds));
  // The `useState` initializer above only runs once, at mount — if `kind`
  // changes afterward (the create/edit form lets the operator switch it),
  // `expanded` would keep pointing at the OLD kind's preset capabilities
  // forever. Resync it whenever `touchedIds` (derived from `kind`, and
  // `catalog` which is effectively static per mount) changes.
  useEffect(() => {
    setExpanded(new Set(touchedIds));
  }, [touchedIds]);
  const [moreOpen, setMoreOpen] = useState(false);
  /**
   * The last change the cap refused (#13113), shown where it was asked for:
   * `origin` is the capability whose header or operation was clicked, or
   * `RECOMMENDED_ORIGIN` for the recommended-preset button. Cleared by the
   * next change that goes through.
   */
  const [refused, setRefused] = useState<{ origin: string; added: number; left: number } | null>(null);
  /**
   * #13237: a high-impact capability's header tick held for confirmation.
   * `added` is the operation keys the dialog says the tick adds; Confirm
   * recomputes the tick and commits only if it still adds exactly these
   * (`confirmHighImpact`), Cancel drops it.
   */
  const [pendingHighImpact, setPendingHighImpact] = useState<{ capabilityId: string; added: string[] } | null>(null);
  // A refusal describes the list as it stood when it was clicked; once the
  // entries or the kind change from outside (a draft reset, a kind switch)
  // its numbers are stale. A refused click never changes `entries`, so this
  // cannot clear a refusal the moment it is shown. Keyed on the entries'
  // CONTENT: the guided flow passes a fresh array on every render. A held
  // high-impact tick is computed from the same entries, so it goes too.
  const entriesKey = entries.join('\n');
  useEffect(() => {
    setRefused(null);
    setPendingHighImpact(null);
  }, [entriesKey, kind]);

  const { selected, unrecognised } = useMemo(() => entriesToSelection(entries, catalog), [entries, catalog]);

  type LabelledTool = Pick<AgentToolCatalogDto['tools'][number], 'name' | 'label'>;
  const toolLabel = (tool: LabelledTool) => catalogToolLabel(t, tool.name, tool.label);
  const actionLabel = (tool: LabelledTool, action: string | null) => catalogActionLabel(t, tool.name, action, tool.label);
  const capabilityLabel = (id: string) => catalogCapabilityLabel(t, id);
  const capabilityDescription = (id: string) => catalogCapabilityDescription(t, id);

  /**
   * Persistence rule (spec §4.3): every change is written through the
   * SELECTION, never the raw entries the draft happened to arrive with. A
   * bare multi-op entry (`bare_multi_op`) already folded its operations into
   * `selected` when `entries` was parsed, so round-tripping through
   * `selectionToEntries` normalises it away on the very next change. Every
   * other unrecognised reason (`unknown_tool`, `unreachable_tool`,
   * `read_only`) names an entry the selection model could never represent —
   * a tool that doesn't exist, one the agent can't reach, or one whose only
   * effect is already always-on — so those are carried over verbatim on an
   * unrelated change; only the explicit Remove button drops them.
   */
  const measure = (next: Set<string>) => {
    const preserved = unrecognised.filter((u) => u.reason !== 'bare_multi_op').map((u) => u.entry);
    const nextEntries = [...selectionToEntries(next, catalog), ...preserved];
    // Measured against the CURRENT selection written out the same way, not the
    // raw `entries`: a bare multi-operation entry (`tool`) is one raw entry
    // but one entry per operation once any change is saved, so comparing with
    // the raw count would read that expansion as an addition and refuse an
    // untick.
    const baseline = selectionToEntries(selected, catalog).length + preserved.length;
    // #13113: the API refuses a toolAllowlist longer than the bound, so a
    // change that would GROW the list past it is refused here, before save,
    // and says how many it would add and how much room is left. A change that
    // keeps or shrinks the count always goes through, so an agent saved over
    // the bound (by an older client, say) can still be opened and reduced.
    const overBound = nextEntries.length > AI_AGENT_TOOL_ALLOWLIST_MAX && nextEntries.length > baseline;
    return { nextEntries, baseline, overBound };
  };

  const capabilityByOpKey = useMemo(
    () => new Map(catalog.tools.flatMap((tool) => tool.operations.map((op) => [op.key, tool.capability] as const))),
    [catalog],
  );

  /**
   * #13236 W2: the live chosen set after a commit that went through. Only
   * capabilities whose operations the commit changed are judged, and `flow__`
   * entries never count (planning decision 7). Judged over the whole
   * capability with the shared rule the API list uses, so a header ticked
   * under a search adds the id only when the capability is now complete.
   */
  const reportChosen = (next: Set<string>, nextEntries: string[]) => {
    if (!onChosenChange) return;
    const touched = new Set<string>();
    const unticked = new Set<string>();
    for (const key of new Set([...selected, ...next])) {
      if (selected.has(key) === next.has(key) || key.startsWith(FLOW_TOOL_PREFIX)) continue;
      const capabilityId = capabilityByOpKey.get(key);
      if (!capabilityId) continue;
      touched.add(capabilityId);
      if (selected.has(key)) unticked.add(capabilityId);
    }
    if (touched.size === 0) return;
    const full = new Set(chosenInFull(nextEntries, catalog, ceiling));
    const live = new Set(chosenCapabilities);
    for (const capabilityId of touched) {
      if (full.has(capabilityId)) live.add(capabilityId);
      else if (unticked.has(capabilityId)) live.delete(capabilityId);
    }
    const nextChosen = [...live].sort();
    const current = [...new Set(chosenCapabilities)].sort();
    if (nextChosen.length === current.length && nextChosen.every((id, i) => id === current[i])) return;
    onChosenChange(nextChosen);
  };

  const commit = (next: Set<string>, origin: string) => {
    const { nextEntries, baseline, overBound } = measure(next);
    if (overBound) {
      setRefused({
        origin,
        added: nextEntries.length - baseline,
        left: Math.max(0, AI_AGENT_TOOL_ALLOWLIST_MAX - baseline),
      });
      return;
    }
    setRefused(null);
    onChange(nextEntries);
    reportChosen(next, nextEntries);
  };

  const toggleOperation = (key: string) => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    commit(next, capabilityByOpKey.get(key) ?? key);
  };

  const mutatingOpsFor = (capabilityId: string) =>
    catalog.tools.filter((tool) => tool.capability === capabilityId).flatMap((tool) => tool.operations.filter((op) => !op.readOnly));

  const searchLower = search.trim().toLowerCase();
  type CatalogTool = AgentToolCatalogDto['tools'][number];
  type CatalogOperation = CatalogTool['operations'][number];
  // A search narrows each capability to the operations that match it; only
  // when NO operation matches but the capability's own label/description
  // does are all of its operations shown (#5048 QA — "isolate" used to
  // surface all twelve security operations because the capability blurb
  // mentions isolating devices, burying the one matching row). Computed
  // ONCE per search term: the header checkbox, its "N of M" count, the
  // capability list and the rows all read the same map, so nothing the
  // operator cannot see is ever toggled on their behalf. Labels are resolved
  // through `t` directly here (rather than the render-scoped helpers above)
  // so the memo's inputs are exactly the search term, the catalog and `t`.
  const visibleOpKeysByCapability = useMemo(() => {
    const matches = (text: string) => text.toLowerCase().includes(searchLower);
    const operationMatches = (tool: CatalogTool, op: CatalogOperation): boolean =>
      matches(tool.name) || matches(catalogToolLabel(t, tool.name, tool.label)) || matches(op.key)
      || matches(catalogActionLabel(t, tool.name, op.action, tool.label));
    const capabilityItselfMatches = (id: string): boolean =>
      matches(catalogCapabilityLabel(t, id)) || matches(catalogCapabilityDescription(t, id));

    const map = new Map<string, ReadonlySet<string> | null>();
    for (const cap of catalog.capabilities) {
      if (!searchLower) {
        map.set(cap.id, null); // null = unrestricted
        continue;
      }
      const matching = new Set<string>();
      for (const tool of catalog.tools) {
        if (tool.capability !== cap.id) continue;
        for (const op of tool.operations) if (!op.readOnly && operationMatches(tool, op)) matching.add(op.key);
      }
      if (matching.size > 0) map.set(cap.id, matching);
      else if (capabilityItselfMatches(cap.id)) map.set(cap.id, null);
      // else: absent = the capability is hidden entirely
    }
    return map;
  }, [searchLower, catalog, t]);
  const visibleOpsFor = (capabilityId: string): CatalogOperation[] => {
    const keys = visibleOpKeysByCapability.get(capabilityId);
    const ops = mutatingOpsFor(capabilityId);
    return keys === null || keys === undefined ? ops : ops.filter((op) => keys.has(op.key));
  };
  const stateFor = (capabilityId: string) =>
    capabilityState(capabilityId, selected, catalog, ceiling, visibleOpKeysByCapability.get(capabilityId) ?? null);

  /**
   * What a click on `capabilityId`'s header does to the CURRENT selection:
   * unticks every visible operation when the header reads "all", otherwise
   * ticks every visible in-ceiling one. `added` is the keys the tick adds.
   * Read again at Confirm, so a held tick never commits a stale selection.
   */
  const headerTick = (capabilityId: string) => {
    const ops = visibleOpsFor(capabilityId);
    const ticking = stateFor(capabilityId).checked !== 'all';
    const next = new Set(selected);
    if (!ticking) {
      for (const op of ops) next.delete(op.key);
    } else {
      for (const op of ops) if (isWithinCeiling(op.key, ceiling)) next.add(op.key);
    }
    const added = [...next].filter((key) => !selected.has(key));
    return { ticking, next, added };
  };

  /** #13237: ticking a high-impact header asks first; nothing else does. A
   *  tick the payload bound refuses goes straight to `commit`, which shows the
   *  refusal, and a tick that adds nothing has nothing to confirm. */
  const asksFirst = (capabilityId: string, tick: ReturnType<typeof headerTick>) =>
    tick.ticking &&
    catalog.capabilities.find((c) => c.id === capabilityId)?.tone === 'high' &&
    tick.added.length > 0 &&
    !measure(tick.next).overBound;

  const toggleCapability = (capabilityId: string) => {
    const tick = headerTick(capabilityId);
    if (asksFirst(capabilityId, tick)) {
      setPendingHighImpact({ capabilityId, added: tick.added });
      return;
    }
    commit(tick.next, capabilityId);
  };

  /**
   * The catalog (flow tools arrive after the base catalog) or the ceiling (an
   * organization row's baseline resolves after mount) can change while the
   * dialog is open, so the tick is computed again from the current selection.
   * Same additions as the dialog showed: commit. Different additions: keep the
   * dialog open with the new count. Nothing to add any more, or the bound now
   * refuses: close it and run the tick the ordinary way. A tick that became an
   * untick is dropped: the operator confirmed a grant, not a removal.
   */
  const confirmHighImpact = () => {
    if (!pendingHighImpact) return;
    const { capabilityId, added: shown } = pendingHighImpact;
    const tick = headerTick(capabilityId);
    if (asksFirst(capabilityId, tick)) {
      const same = tick.added.length === shown.length && tick.added.every((key) => shown.includes(key));
      if (!same) {
        setPendingHighImpact({ capabilityId, added: tick.added });
        return;
      }
    }
    setPendingHighImpact(null);
    if (tick.ticking) commit(tick.next, capabilityId);
  };

  const toggleExpanded = (capabilityId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(capabilityId)) next.delete(capabilityId);
      else next.add(capabilityId);
      return next;
    });
  };

  const removeUnrecognised = (entry: string) => {
    setRefused(null);
    onChange(entries.filter((e) => e !== entry));
  };

  /**
   * #13236 W2 — the review row. A capability in the live chosen set whose
   * in-ceiling operations the agent does not all hold says how many, with the
   * shared rule the API agents list uses for its badge. Shown only once the
   * ceiling question is settled: while an organization row's ceiling is
   * loading or failed, or the row has no baseline (it is inert), "in-ceiling"
   * cannot be judged, so nothing is claimed.
   */
  const ceilingSettled = ceilingState === 'not_applicable' || (ceilingState === 'resolved' && ceiling !== null);
  const ungrantedByCapability: Record<string, string[]> = ceilingSettled
    ? ungrantedOperationsByCapability(chosenCapabilities, entries, catalog, ceiling)
    : {};
  /** Capabilities whose Review was pressed: expanded, ungranted operations marked. */
  const [reviewing, setReviewing] = useState<Set<string>>(() => new Set());
  const stopTracking = (capabilityId: string) => {
    onChosenChange?.(chosenCapabilities.filter((id) => id !== capabilityId));
  };

  const preset = catalog.presets[kind] ?? [];
  // "Applied" reads against what the ceiling actually allows this row to
  // select — a preset key the ceiling excludes can never be checked, so
  // requiring it too would leave the button permanently un-appliable for an
  // org row whose partner baseline doesn't cover the full preset.
  const presetKeysInCeiling = preset.filter((key) => isWithinCeiling(key, ceiling));
  const presetApplied = presetKeysInCeiling.length > 0 && presetKeysInCeiling.every((key) => selected.has(key));
  const applyRecommended = () => {
    const next = new Set(selected);
    for (const key of preset) if (isWithinCeiling(key, ceiling)) next.add(key);
    commit(next, RECOMMENDED_ORIGIN);
  };

  const readOnlyTools = catalog.tools.filter((tool) => tool.readOnly);
  const withOperations = catalog.capabilities.filter((cap) => mutatingOpsFor(cap.id).length > 0);
  const visible = withOperations.filter((cap) => visibleOpKeysByCapability.has(cap.id));
  const primaryCapabilities = searchLower ? visible : visible.filter((cap) => touchedIds.has(cap.id));
  const moreCapabilities = searchLower ? [] : visible.filter((cap) => !touchedIds.has(cap.id));

  // A review row inside the collapsed "More capabilities" list would be out
  // of sight, so the list opens once the first time one appears there.
  const reviewInMoreKey = moreCapabilities
    .filter((cap) => (ungrantedByCapability[cap.id]?.length ?? 0) > 0)
    .map((cap) => cap.id)
    .join(',');
  const openedMoreForReview = useRef(false);
  useEffect(() => {
    if (reviewInMoreKey && !openedMoreForReview.current) {
      openedMoreForReview.current = true;
      setMoreOpen(true);
    }
  }, [reviewInMoreKey]);
  const review = (capabilityId: string) => {
    setReviewing((prev) => new Set(prev).add(capabilityId));
    setExpanded((prev) => new Set(prev).add(capabilityId));
    if (moreCapabilities.some((cap) => cap.id === capabilityId)) setMoreOpen(true);
  };

  const summary = useMemo(() => summarise(selected, catalog, mode, outcomeContext), [selected, catalog, mode, outcomeContext]);
  // Each count pluralises on its own (#5048 QA: "1 approval requests"), so the
  // parenthetical is assembled from pre-pluralised phrases and interpolated
  // as one `breakdown` string — i18next drives a key's plural form off a
  // single `count`, which the sentence already spends on the operations.
  // Joined with the locale's own list conjunction, the same way the review
  // card (`AgentSummaryCard.tsx`) renders its copy of this breakdown.
  const breakdown = new Intl.ListFormat(resolvedFormattingLocale(), { style: 'long', type: 'conjunction' }).format([
    t('aiAgentsPage.catalog.approvalRequestCount', { count: summary.approvalRequests }),
    t('aiAgentsPage.catalog.loggedProposalCount', { count: summary.loggedProposals }),
    ...(mode === 'act' ? [t('aiAgentsPage.catalog.unattendedCount', { count: summary.unattended.length })] : []),
  ]);
  const searchInputId = useId();
  const showNamesLabelId = useId();

  // Fleet Designer (W01): the designer kind's tool allowlist is fixed
  // (`DESIGN_TOOL_ALLOWLIST` + `submit_fleet_design`) — every reachable tool
  // is read-only, and there is no mutating capability to choose. Rendering
  // the full picker would offer a selectable list that can never be
  // meaningfully populated; showing only the always-on section plus a note
  // is what the operator actually needs to see. Placed after every hook
  // above so the early return can never change hook call order across
  // renders.
  if (kind === 'designer') {
    return (
      <div className="space-y-3" data-testid="capability-picker">
        {readOnlyTools.length > 0 && (
          <details className="rounded-md border p-2" open>
            <summary className="cursor-pointer text-xs font-medium text-muted-foreground" data-testid="capability-picker-always-on">
              {t('aiAgentsPage.catalog.alwaysOnCount', { count: readOnlyTools.length })}
            </summary>
            <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
              {readOnlyTools.map((tool) => (
                <li key={tool.name}>{toolLabel(tool)}</li>
              ))}
            </ul>
          </details>
        )}
        <p className="text-xs text-muted-foreground" data-testid="capability-picker-designer-readonly">
          {t('aiAgentsPage.catalog.designerReadOnly')}
        </p>
      </div>
    );
  }

  const refusalNotice = (origin: string) =>
    refused && refused.origin === origin ? (
      <p
        role="status"
        className="rounded-md border border-warning-strong/50 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
        data-testid="capability-picker-allowlist-refused"
      >
        {t('aiAgentsPage.catalog.allowlistCapRefused', {
          count: refused.added,
          left: refused.left,
          max: AI_AGENT_TOOL_ALLOWLIST_MAX,
        })}
      </p>
    ) : null;

  const renderCapability = (capabilityId: string) => {
    const cap = catalog.capabilities.find((c) => c.id === capabilityId);
    if (!cap) return null;
    const state = stateFor(capabilityId);
    const isOpen = expanded.has(capabilityId) || searchLower !== '';
    const enabledOps = visibleOpsFor(capabilityId);
    const capDisabled = enabledOps.length > 0 && enabledOps.every((op) => !isWithinCeiling(op.key, ceiling));
    const capTools = catalog.tools.filter((tool) => tool.capability === capabilityId && tool.operations.some((op) => !op.readOnly));
    const visibleKeys = visibleOpKeysByCapability.get(capabilityId) ?? null;
    const ungranted = ungrantedByCapability[capabilityId] ?? [];
    const marked = reviewing.has(capabilityId) ? new Set(ungranted) : null;

    return (
      <li key={capabilityId} data-testid={`capability-row-${capabilityId}`}>
        <div className="flex items-start gap-2 px-3 py-2.5">
          <input
            ref={(el) => {
              if (el) el.indeterminate = state.checked === 'some';
            }}
            type="checkbox"
            aria-label={capabilityLabel(capabilityId)}
            className="mt-1 h-4 w-4 shrink-0 rounded border focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            checked={state.checked === 'all'}
            aria-checked={state.checked === 'some' ? 'mixed' : state.checked === 'all'}
            disabled={!mayChange || capDisabled}
            onChange={() => toggleCapability(capabilityId)}
            data-testid={`capability-checkbox-${capabilityId}`}
          />
          <button
            type="button"
            className="flex flex-1 items-start gap-2 rounded-md text-left focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={isOpen}
            onClick={() => toggleExpanded(capabilityId)}
            data-testid={`capability-toggle-${capabilityId}`}
          >
            {isOpen ? (
              <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="flex-1">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-medium">{capabilityLabel(capabilityId)}</span>
                {cap.tone === 'high' && (
                  <span className={badgeClass('accent', { size: 'sm' })}>{t('aiAgentsPage.catalog.highImpact')}</span>
                )}
                {capDisabled && (
                  <span className={badgeClass('muted', { size: 'sm' })}>{t('aiAgentsPage.catalog.notInCeiling')}</span>
                )}
              </span>
              <span className="block text-xs text-muted-foreground">{capabilityDescription(capabilityId)}</span>
              <span className="block text-xs text-muted-foreground">
                {t('aiAgentsPage.catalog.operationsCount', {
                  selected: state.selectedCount,
                  total: state.totalCount,
                  // Pluralises "operation(s)" on the total, not the selected
                  // count — "1 of 1 operation" reads correctly even when
                  // `selected` is 0.
                  count: state.totalCount,
                })}
              </span>
            </span>
          </button>
        </div>
        {ungranted.length > 0 && (
          <div className="px-3 pb-2.5">
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning-strong/50 bg-warning/10 px-3 py-2">
              <div className="min-w-48 flex-1">
                <p className="text-xs font-medium text-warning-ink" data-testid={`capability-ungranted-ops-${capabilityId}`}>
                  {t('aiAgentsPage.catalog.ungrantedOperations', { count: ungranted.length })}
                </p>
                <p className="text-xs text-muted-foreground">{t('aiAgentsPage.catalog.ungrantedOperationsHint')}</p>
              </div>
              <button
                type="button"
                aria-label={t('aiAgentsPage.catalog.ungrantedOperationsReviewFor', { name: capabilityLabel(capabilityId) })}
                onClick={() => review(capabilityId)}
                className="rounded-md border bg-background px-2 py-0.5 text-xs font-medium focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`capability-ungranted-ops-review-${capabilityId}`}
              >
                {t('aiAgentsPage.catalog.ungrantedOperationsReview')}
              </button>
              <button
                type="button"
                disabled={!mayChange}
                aria-label={t('aiAgentsPage.catalog.ungrantedOperationsStopTrackingFor', { name: capabilityLabel(capabilityId) })}
                onClick={() => stopTracking(capabilityId)}
                className="rounded-md border bg-background px-2 py-0.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-60 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`capability-ungranted-ops-stop-${capabilityId}`}
              >
                {t('aiAgentsPage.catalog.ungrantedOperationsStopTracking')}
              </button>
            </div>
          </div>
        )}
        {refused?.origin === capabilityId && <div className="px-3 pb-2.5">{refusalNotice(capabilityId)}</div>}
        {isOpen && (
          <div className="space-y-2 border-t bg-muted/20 px-3 py-2">
            {capTools.map((tool) => {
              const allMutating = tool.operations.filter((op) => !op.readOnly);
              const mutating = visibleKeys === null ? allMutating : allMutating.filter((op) => visibleKeys.has(op.key));
              if (mutating.length === 0) return null;
              return (
                <div key={tool.name}>
                  {/* The tool heading keys off the tool's FULL operation count, so a
                      search that narrows a multi-op tool to one row still says
                      which tool that row belongs to. */}
                  {allMutating.length > 1 && <p className="pl-6 text-xs font-semibold text-muted-foreground">{toolLabel(tool)}</p>}
                  <ul>
                    {mutating.map((op) => {
                      const outcome = outcomeFor(op, mode, outcomeContext);
                      const blockedBy = unattendedBlockedBy(op, mode, outcomeContext);
                      return (
                        <OperationRow
                          key={op.key}
                          op={op}
                          label={actionLabel(tool, op.action)}
                          checked={selected.has(op.key)}
                          mayChange={mayChange}
                          withinCeiling={isWithinCeiling(op.key, ceiling)}
                          outcome={outcome}
                          outcomeLabel={t(/* i18n-dynamic */ `aiAgentsPage.catalog.outcome.${outcome}`)}
                          showKey={showNames}
                          policyDecidableTitle={t('aiAgentsPage.catalog.preauthorizable')}
                          notInCeilingLabel={t('aiAgentsPage.catalog.notInCeiling')}
                          note={blockedBy === 'authorized_scripts' ? t('aiAgentsPage.catalog.scriptGateNote') : undefined}
                          flag={
                            marked?.has(op.key)
                              ? { label: t('aiAgentsPage.catalog.ungrantedOperationTag'), testId: `capability-ungranted-op-${idSafe(op.key)}` }
                              : undefined
                          }
                          onToggle={toggleOperation}
                        />
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="space-y-3" data-testid="capability-picker">
      <p className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `aiAgentsPage.catalog.modeLine.${mode}`)}</p>

      {preset.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 p-3"
          data-testid="capability-picker-recommended"
        >
          <div>
            <p className="text-sm font-medium">
              {t('aiAgentsPage.catalog.recommendedTitle', { kind: t(/* i18n-dynamic */ `aiAgentsPage.kinds.${kind}`) })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('aiAgentsPage.catalog.recommendedDescription', { kind: t(/* i18n-dynamic */ `aiAgentsPage.kinds.${kind}`) })}
            </p>
          </div>
          <button
            type="button"
            onClick={applyRecommended}
            disabled={!mayChange || presetApplied}
            className="rounded-md border px-3 py-1.5 text-sm font-medium focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
            data-testid="capability-picker-recommended-apply"
          >
            {presetApplied ? t('aiAgentsPage.catalog.recommendedApplied') : t('aiAgentsPage.catalog.recommendedApply')}
          </button>
          {refused?.origin === RECOMMENDED_ORIGIN && <div className="basis-full">{refusalNotice(RECOMMENDED_ORIGIN)}</div>}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-48 flex-1">
          <label htmlFor={searchInputId} className="sr-only">
            {t('aiAgentsPage.catalog.searchPlaceholder')}
          </label>
          <input
            id={searchInputId}
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('aiAgentsPage.catalog.searchPlaceholder')}
            className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="capability-picker-search"
          />
        </div>
        <div className="flex items-center gap-2">
          <span id={showNamesLabelId} className="text-xs font-medium">
            {t('aiAgentsPage.catalog.showToolNames')}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={showNames}
            aria-labelledby={showNamesLabelId}
            onClick={() => setShowNames((v) => !v)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
              showNames ? 'bg-emerald-500/80' : 'bg-muted'
            }`}
            data-testid="capability-picker-show-names"
          >
            <span
              aria-hidden="true"
              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition ${
                showNames ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </div>

      {readOnlyTools.length > 0 && (
        <details className="rounded-md border p-2">
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground" data-testid="capability-picker-always-on">
            {t('aiAgentsPage.catalog.alwaysOnCount', { count: readOnlyTools.length })}
          </summary>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
            {readOnlyTools.map((tool) => (
              <li key={tool.name}>{toolLabel(tool)}</li>
            ))}
          </ul>
        </details>
      )}

      <ul className="divide-y rounded-lg border" data-testid="capability-picker-list">
        {primaryCapabilities.map((cap) => renderCapability(cap.id))}
      </ul>

      {moreCapabilities.length > 0 && (
        <details className="rounded-md border p-2" open={moreOpen} onToggle={(e) => setMoreOpen((e.target as HTMLDetailsElement).open)}>
          <summary className="cursor-pointer text-sm font-medium" data-testid="capability-picker-more">
            {t('aiAgentsPage.catalog.moreCapabilities', { count: moreCapabilities.length })}
          </summary>
          <p className="mt-1 text-xs text-muted-foreground">{t('aiAgentsPage.catalog.moreCapabilitiesHint')}</p>
          <ul className="mt-2 divide-y rounded-lg border">{moreCapabilities.map((cap) => renderCapability(cap.id))}</ul>
        </details>
      )}

      {unrecognised.length > 0 && (
        <div className="rounded-md border border-destructive/40 p-3" data-testid="capability-picker-unrecognised">
          <p className="text-xs font-medium">{t('aiAgentsPage.catalog.unrecognisedTitle')}</p>
          <ul className="mt-1.5 space-y-1.5">
            {unrecognised.map((entry) => (
              <li key={entry.entry} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>
                  <span className="font-mono">{entry.entry}</span>
                  {' — '}
                  {t(/* i18n-dynamic */ `aiAgentsPage.catalog.unrecognised.${entry.reason}`)}
                </span>
                <button
                  type="button"
                  disabled={!mayChange}
                  aria-label={t('aiAgentsPage.catalog.removeFor', { name: entry.entry })}
                  onClick={() => removeUnrecognised(entry.entry)}
                  className="rounded-md border px-2 py-0.5 font-medium disabled:cursor-not-allowed disabled:opacity-60 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`capability-picker-unrecognised-remove-${idSafe(entry.entry)}`}
                >
                  {t('aiAgentsPage.catalog.remove')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-xs text-muted-foreground" data-testid="capability-picker-summary">
        {t(/* i18n-dynamic */ `aiAgentsPage.catalog.summary.${mode}`, {
          operations: summary.operations,
          // i18next pluralises the WHOLE key (summary.<mode>_one/_other) off
          // a single `count` — that has to be the operations count, since
          // it's the sentence's primary noun. The capabilities count is a
          // SECOND noun in the same sentence with its own plural form, which
          // one `count` can't drive too — so it's pre-pluralised into its own
          // phrase here and interpolated as `capabilityPhrase`, rather than
          // pluralising "capabilities" inside the summary string itself.
          count: summary.operations,
          capabilityPhrase: t('aiAgentsPage.catalog.capabilityCount', { count: summary.capabilities }),
          breakdown,
        })}
      </p>

      <ConfirmDialog
        // A changed question is a new dialog: ConfirmDialog latches Confirm
        // until it closes, so keeping it open with a new count needs a fresh one.
        key={pendingHighImpact?.added.join('\n') ?? ''}
        open={pendingHighImpact !== null}
        onClose={() => setPendingHighImpact(null)}
        onConfirm={confirmHighImpact}
        variant="warning"
        title={t('aiAgentsPage.catalog.highImpactConfirm.title', {
          capability: pendingHighImpact ? capabilityLabel(pendingHighImpact.capabilityId) : '',
        })}
        message={t('aiAgentsPage.catalog.highImpactConfirm.message', {
          capability: pendingHighImpact ? capabilityLabel(pendingHighImpact.capabilityId) : '',
          count: pendingHighImpact?.added.length ?? 0,
        })}
        confirmLabel={t('aiAgentsPage.catalog.highImpactConfirm.confirm')}
        dialogTestId="capability-high-impact-confirm"
        confirmTestId="capability-high-impact-confirm-grant"
      />
    </div>
  );
}
