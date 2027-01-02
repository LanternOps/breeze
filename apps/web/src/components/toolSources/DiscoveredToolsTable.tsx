import { useId, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { useMayChange } from '../settings/PermissionFieldset';
import { handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { runClientAction } from '../../lib/runClientAction';
import { ResponsiveTable, DataCard } from '../shared/ResponsiveTable';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { useListFocus } from '../shared/list/useListFocus';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from '../settings/useSortedPages';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import { Switch } from '../pam/ui';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { bulkTools, listSourceTools, patchSourceTool, type ToolSourceKind, type ToolSourceToolDto, type ToolTier } from './api';
import { isUnusable, operationOf } from './toolUsable';
import { useEnableSelected, withTool, type UpdateTools } from './useEnableSelected';

const TIERS: ToolTier[] = [1, 2, 3];

/** The actions stay at the right edge of a table that is wider than the page, and the switch beside them: `right-24` is their width. */
const STICKY_ACTIONS = 'sticky right-0 z-[1] w-24 min-w-24 bg-card';
const STICKY_ENABLED = 'sticky right-24 z-[1] bg-card shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.15)]';

/**
 * Pans the table until a button that got the focus is clear of those columns:
 * for the browser a button under them is in view. By keyboard only, since a
 * button that moves while it is pressed gets no click.
 */
function panFromUnderColumns(target: Element): void {
  const column = target.closest('tr')?.querySelector('[data-stays]');
  const scroller = target.closest('table')?.parentElement;
  if (!column || !scroller || target.tagName !== 'BUTTON' || !target.matches(':focus-visible')) return;
  const under = target.getBoundingClientRect().right - column.getBoundingClientRect().left;
  if (under > 0) scroller.scrollLeft += under + 8;
}

/** A tier that somebody chose and has not saved, with the tier and the definition of the tool that they saw. */
interface TierChoice { tier: ToolTier; from: ToolTier; revision: string }

/**
 * The discovered tools of one source (#5216 W01 PR C): what the assistant may
 * call, and at what approval bar. Every mutation goes through
 * `runClientAction` (CLAUDE.md, "Web Mutation Handlers"). The buttons for all
 * tools use the API's own bulk route; selected tools are enabled one by one
 * (`useEnableSelected`), with one outcome for all of them.
 */
export function DiscoveredToolsTable({
  sourceId,
  kind = 'mcp',
  tools,
  canChange = true,
  sourceActive = true,
  updateTools,
  onChanged,
  onTest,
}: {
  sourceId: string;
  /** Which columns to show; defaults to MCP (no method/path). */
  kind?: ToolSourceKind;
  tools: ToolSourceToolDto[];
  /** The viewer may change this source's tools; without it none can be selected. */
  canChange?: boolean;
  /** The source works; the server tests no tool of one that does not. */
  sourceActive?: boolean;
  /** Takes what an answer says about the tools into the list, before it is read again. */
  updateTools?: UpdateTools;
  onChanged: () => void;
  onTest: (tool: ToolSourceToolDto) => void;
}) {
  const { t } = useTranslation('toolSources');
  const mayTest = useMayChange('external_tools', 'use');
  const baseId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, t('tools.heading'));
  // The ref holds a second press of the same moment, which still sees the old state.
  const savingRef = useRef(new Set<string>());
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const [choices, setChoices] = useState<Readonly<Record<string, TierChoice>>>({});
  /** The newest choice, and the tools whose choice was dropped before it: those were read out already. */
  const [lastChosen, setLastChosen] = useState<{ id: string; droppedBefore: string[] } | null>(null);
  const [confirmingEnableReads, setConfirmingEnableReads] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const isOpenapi = kind === 'openapi';
  /**
   * The chosen tier that is not saved, or null. Setting a tier is also the
   * review of a tool, so for one that needs it the tier it has can be saved too.
   */
  const unsavedTier = (tool: ToolSourceToolDto): ToolTier | null => {
    const choice = choices[tool.id];
    if (!canChange || !choice || tool.removedAt !== null || choiceIsOld(tool)) return null;
    return choice.tier !== tool.tier || tool.reviewNeeded ? choice.tier : null;
  };
  /** The tool is no longer what it was when its tier was chosen: that choice does not count. */
  const choiceIsOld = (tool: ToolSourceToolDto): boolean => {
    const choice = choices[tool.id];
    return choice !== undefined && (choice.revision !== tool.revision || choice.from !== tool.tier);
  };
  const unsaved = tools.filter((tool) => unsavedTier(tool) !== null);
  useUnsavedGuard(unsaved.length > 0, t('tools.tierLeave'));
  const dropped = tools.filter(choiceIsOld);
  const newlyDropped = dropped.filter((tool) => !lastChosen?.droppedBefore.includes(tool.id));
  const lastUnsaved = unsaved.find((tool) => tool.id === lastChosen?.id);
  const tierStatus = newlyDropped.length > 0
    ? t('tools.tierDroppedStatus', { names: newlyDropped.map((tool) => tool.qualifiedName).join(', ') })
    : lastUnsaved ? t('tools.tierNotSavedStatus', { name: lastUnsaved.qualifiedName }) : '';

  const dropChoice = (id: string) => setChoices(({ [id]: _dropped, ...rest }) => rest);

  const { selection, bar, dialog: enableSelectedDialog } = useEnableSelected({
    sourceId,
    // A tool whose row shows a tier that is not saved would be enabled at the other one.
    tools: unsaved.length > 0 ? tools.filter((tool) => unsavedTier(tool) === null) : tools,
    updateTools,
    onChanged,
  });
  const list = useSortedPages({
    rows: tools,
    testId: 'tools',
    valueOf: {
      name: (tool) => tool.qualifiedName,
      method: (tool) => (isOpenapi ? operationOf(tool)?.method : null),
      path: (tool) => (isOpenapi ? operationOf(tool)?.path : null),
      proposed: (tool) => tool.proposedTier,
      tier: (tool) => tool.tier,
      // The tools that are on stand first.
      enabled: (tool) => (tool.enabled ? 0 : 1),
    },
  });
  const columns = [
    list.column('name', t('tools.name')),
    ...(isOpenapi ? [list.column('method', t('tools.method')), list.column('path', t('tools.path'))] : []),
    list.column('proposed', t('tools.proposedTier')),
    list.column('tier', t('tools.tier')),
    list.column('enabled', t('tools.enabled')),
  ];
  // A page is ticked without the tools whose tier is still to be saved.
  const tickable = list.pageRows.filter((tool) => unsavedTier(tool) === null);
  const pageState = selection.pageState(tickable);

  const selectBox = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => {
    const reason = selection.selectableReason(tool) ?? (unsavedTier(tool) !== null ? t('tools.tierFirst') : null);
    return (
      <input
        type="checkbox"
        data-testid={`tool-${surface}-${tool.id}-select`}
        aria-label={t('common:list.selection.selectRow', { name: tool.qualifiedName })}
        title={reason ?? undefined}
        disabled={reason !== null}
        checked={selection.isSelected(tool.id)}
        onChange={(event) => selection.toggleRow(tool, { shiftKey: (event.nativeEvent as MouseEvent).shiftKey, pageRows: tickable })}
      />
    );
  };

  /** A tier is saved for the tool as its row shows it: one that changed meanwhile is shown as it is now, for another look. */
  const isAsShown = async (shown: ToolSourceToolDto): Promise<boolean> => {
    const now = await listSourceTools(fetchWithAuth, sourceId);
    const current = now.find((tool) => tool.id === shown.id);
    if (current && current.revision === shown.revision && current.tier === shown.tier && current.removedAt === shown.removedAt) return true;
    updateTools?.(() => now);
    showToast({ type: 'warning', message: t('tools.tierChangedMeanwhile', { name: shown.qualifiedName }) });
    return false;
  };

  /** `onSaved` runs before the row is drawn with the answer: what it takes away can still hand on the focus. */
  const patch = async (tool: ToolSourceToolDto, body: { tier?: ToolTier; enabled?: boolean }, onSaved?: (saved: ToolSourceToolDto | undefined) => void) => {
    if (savingRef.current.has(tool.id)) return;
    savingRef.current.add(tool.id);
    setSaving(new Set(savingRef.current));
    try {
      if (body.tier !== undefined && !(await isAsShown(tool))) return;
      const saved = await runClientAction(() => patchSourceTool(fetchWithAuth, sourceId, tool.id, body), {
        errorFallback: t('toasts.toolUpdateFailed'),
        successMessage: t('toasts.toolUpdated'),
      });
      onSaved?.(saved);
      if (saved) updateTools?.(withTool(saved));
      onChanged();
    } catch (err) {
      handleActionError(err, t('toasts.toolUpdateFailed'));
    } finally {
      savingRef.current.delete(tool.id);
      setSaving(new Set(savingRef.current));
    }
  };

  const runBulk = async (mode: 'enable_reads' | 'disable_all') => {
    try {
      setBulkBusy(true);
      const result = await runClientAction(() => bulkTools(fetchWithAuth, sourceId, mode), {
        errorFallback: t('toasts.toolUpdateFailed'),
        successMessage: (r) => t('toasts.bulkUpdated', { count: r.updated }),
      });
      if (result) onChanged();
    } catch (err) {
      handleActionError(err, t('toasts.toolUpdateFailed'));
    } finally {
      setBulkBusy(false);
    }
  };

  // What `enable_reads` would actually change: tier-1, not-yet-enabled,
  // usable tools that do NOT still need human review. Mirrors the server's
  // own WHERE clause (bulkToolsAction in service.ts) so the confirmation
  // enumerates exactly the rows the API call will touch — never more, never
  // fewer. An unconditional bulk-enable click previously activated
  // peer-self-declared tier-1 tools with no per-tool human review.
  const enableReadsEligible = tools.filter(
    (tool) => tool.tier === 1 && !tool.enabled && !tool.reviewNeeded && !isUnusable(tool),
  );
  const enableReadsSkippedForReview = tools.filter(
    (tool) => tool.tier === 1 && !tool.enabled && tool.reviewNeeded && !isUnusable(tool),
  ).length;

  // The server enables them at the tier it has, not at the one their row shows.
  const enableReadsUnsaved = enableReadsEligible.filter((tool) => unsavedTier(tool) !== null);

  const flags = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => (
    <div className="flex flex-wrap gap-1">
      {tool.removedAt && (
        <span data-testid={`tool-${surface}-${tool.id}-flag-removed`} className="rounded-full bg-muted px-2 py-0.5 text-xs">
          {t('tools.removed')}
        </span>
      )}
      {tool.lastError === 'name_not_addressable' && (
        <span
          data-testid={`tool-${surface}-${tool.id}-flag-not-addressable`}
          className="rounded-full bg-destructive/10 px-2 py-0.5 text-xs text-destructive"
        >
          {t('tools.notAddressable')}
        </span>
      )}
      {tool.reviewNeeded && (
        <span
          data-testid={`tool-${surface}-${tool.id}-flag-review`}
          className="rounded-full bg-amber-500/10 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400"
        >
          {t('tools.reviewNeeded')}
        </span>
      )}
    </div>
  );

  // `surface` keeps the mobile card's controls addressable WITHOUT colliding
  // with the table's ids: ResponsiveTable renders both trees and hides one
  // with CSS, so a shared id would match twice in jsdom (and for a screen
  // reader walking the DOM).
  const tierSelect = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => {
    const unsavedChoice = unsavedTier(tool);
    const isSaving = saving.has(tool.id);
    const wasDropped = choiceIsOld(tool);
    const selectId = `${baseId}-${surface}-${tool.id}`;
    const noteId = `${selectId}-note`;
    /** The buttons go once the choice is saved or taken back: whoever is on one goes on at the list. */
    const focusSelect = () => document.getElementById(selectId)?.focus();
    const save = (event: ReactMouseEvent<HTMLButtonElement>, tier: ToolTier) => {
      const button = event.currentTarget;
      if (isSaving) return;
      void patch(tool, { tier }, () => {
        if (document.activeElement === button) focusSelect();
        dropChoice(tool.id);
      });
    };
    const discard = () => {
      if (isSaving) return;
      focusSelect();
      dropChoice(tool.id);
    };
    const buttonClass = 'h-8 rounded-md border px-2 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50';
    return (
      <div
        className="flex min-w-0 max-w-full flex-wrap items-center gap-2"
        onFocus={({ target }) => panFromUnderColumns(target)}
      >
        <select
          id={selectId}
          data-testid={`tool-${surface}-${tool.id}-tier`}
          data-focus-first
          aria-label={t('tools.tierFor', { name: tool.qualifiedName })}
          aria-describedby={unsavedChoice !== null || wasDropped ? noteId : undefined}
          aria-disabled={isSaving || undefined}
          // In a row it is as wide as its longest choice (460 px in German) and lay under the switch: its text is cut there.
          title={surface === 'row' ? t(/* i18n-dynamic */ `tools.tier${unsavedChoice ?? tool.tier}`) : undefined}
          className={cn('h-8 min-w-0 max-w-full rounded-md border bg-background px-1.5 text-sm', surface === 'row' && 'w-30 xl:w-36')}
          value={unsavedChoice ?? tool.tier}
          disabled={!canChange || tool.removedAt !== null}
          onChange={(e) => {
            if (isSaving) return;
            const tier = Number(e.target.value) as ToolTier;
            if (tier === tool.tier && !tool.reviewNeeded) return dropChoice(tool.id);
            setLastChosen({ id: tool.id, droppedBefore: dropped.filter(({ id }) => id !== tool.id).map(({ id }) => id) });
            setChoices((current) => ({ ...current, [tool.id]: { tier, from: tool.tier, revision: tool.revision } }));
          }}
        >
          {TIERS.map((tier) => (
            <option key={tier} value={tier}>
              {/* i18n-dynamic: TIERS is a literal tuple in this file. */}
              {t(/* i18n-dynamic */ `tools.tier${tier}`)}
            </option>
          ))}
        </select>
        {wasDropped && <span id={noteId} className="text-xs text-muted-foreground">{t('tools.tierDropped')}</span>}
        {unsavedChoice !== null && (
          <>
            <span id={noteId} className="text-xs text-muted-foreground">{t('tools.tierNotSaved')}</span>
            <button
              type="button"
              data-testid={`tool-${surface}-${tool.id}-tier-save`}
              aria-label={t('tools.tierSaveFor', { name: tool.qualifiedName })}
              aria-disabled={isSaving || undefined}
              className={buttonClass}
              onClick={(event) => save(event, unsavedChoice)}
            >
              {t('tools.tierSave')}
            </button>
            <button
              type="button"
              data-testid={`tool-${surface}-${tool.id}-tier-discard`}
              aria-label={t('tools.tierDiscardFor', { name: tool.qualifiedName })}
              aria-disabled={isSaving || undefined}
              className={buttonClass}
              onClick={discard}
            >
              {t('tools.tierDiscard')}
            </button>
          </>
        )}
        {/* Setting a tier is the review, so the one that is shown can be sent as it is. */}
        {tool.reviewNeeded && canChange && tool.removedAt === null && unsavedChoice === null && (
          <button
            type="button"
            data-testid={`tool-${surface}-${tool.id}-tier-confirm`}
            aria-label={t('tools.confirmTierFor', { name: tool.qualifiedName })}
            aria-disabled={isSaving || undefined}
            className={buttonClass}
            onClick={(event) => save(event, tool.tier)}
          >
            {t('tools.confirmTier')}
          </button>
        )}
      </div>
    );
  };

  const enabledSwitch = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => {
    const testId = `tool-${surface}-${tool.id}-enabled`;
    // On at the saved tier, while the row shows a stricter one, is not what anybody chose.
    const tierFirst = !tool.enabled && unsavedTier(tool) !== null;
    return (
      <Switch
        checked={tool.enabled}
        testId={testId}
        ariaLabel={t('tools.enabledFor', { name: tool.qualifiedName })}
        // Turning a still-reviewNeeded tool ON from its own switch would send a
        // bare { enabled: true }, which the API now refuses — the tier select
        // is the review (clears reviewNeeded server-side). Turning one OFF is
        // never gated. Mirrors the server contract in patchSourceTool.
        disabled={!canChange || isUnusable(tool) || tierFirst || (tool.reviewNeeded && !tool.enabled)}
        // While its row is saved it only takes no press: disabled, it would lose the focus.
        ariaDisabled={saving.has(tool.id)}
        title={tierFirst ? t('tools.tierFirst') : undefined}
        onToggle={() => void patch(tool, { enabled: !tool.enabled }, (saved) => {
          // Off and in need of review: the switch cannot be used until the tier is set.
          const offForNow = saved && !saved.enabled && (saved.reviewNeeded || unsavedTier(saved) !== null);
          if (offForNow && document.activeElement?.getAttribute('data-testid') === testId) {
            document.getElementById(`${baseId}-${surface}-${tool.id}`)?.focus();
          }
        })}
      />
    );
  };

  const offersTest = (tool: ToolSourceToolDto) => mayTest && tool.tier === 1 && !isUnusable(tool);
  // The test route takes the tools that the assistant can call: enabled, and of an active source.
  const testOffReason = (tool: ToolSourceToolDto) =>
    !sourceActive ? t('tools.testSourceInactive') : !tool.enabled ? t('tools.testOnlyEnabled') : null;

  const testButton = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => {
    if (!offersTest(tool)) return null;
    const offReason = testOffReason(tool);
    return (
      <button
        type="button"
        data-testid={`tool-${surface}-${tool.id}-test`}
        aria-label={t('tools.testFor', { name: tool.qualifiedName })}
        aria-disabled={offReason !== null || undefined}
        // A phone has no title to point at: a card says it in words below.
        title={surface === 'row' ? offReason ?? undefined : undefined}
        aria-describedby={surface === 'card' && offReason !== null ? `${baseId}-test-off-${tool.id}` : undefined}
        className="h-8 rounded-md border px-2 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        onClick={() => { if (offReason === null) onTest(tool); }}
      >
        {t('tools.test')}
      </button>
    );
  };

  const selectAll = (testId: string) => (
    <input
      type="checkbox"
      data-testid={testId}
      aria-label={t('common:list.selection.selectPage')}
      checked={pageState === 'all'}
      ref={(input) => { if (input) input.indeterminate = pageState === 'some'; }}
      onChange={() => selection.togglePage(tickable)}
    />
  );

  if (tools.length === 0) {
    return (
      <p data-testid="tools-empty" className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
        {t('tools.empty')}
      </p>
    );
  }

  return (
    <div ref={rootRef} className={`space-y-3 ${canChange && bar ? 'pb-20 sm:pb-0' : ''}`}>
      {canChange && <div className="flex flex-wrap justify-end gap-2">
        <button type="button" data-testid="tools-enable-reads" className="h-8 rounded-md border px-2 text-sm" onClick={() => setConfirmingEnableReads(true)}>
          {t('tools.enableReads')}
        </button>
        <button type="button" data-testid="tools-disable-all" className="h-8 rounded-md border px-2 text-sm" onClick={() => void runBulk('disable_all')}>
          {t('tools.disableAll')}
        </button>
      </div>}

      <ConfirmDialog
        open={confirmingEnableReads}
        onClose={() => setConfirmingEnableReads(false)}
        onConfirm={() => {
          setConfirmingEnableReads(false);
          void runBulk('enable_reads');
        }}
        title={t('tools.enableReadsConfirmTitle')}
        message={
          enableReadsEligible.length > 0
            ? t('tools.enableReadsConfirmMessage', { count: enableReadsEligible.length })
            : t('tools.enableReadsConfirmEmpty')
        }
        confirmLabel={t('tools.enableReads')}
        variant="warning"
        isLoading={bulkBusy}
        confirmDisabled={enableReadsEligible.length === 0 || enableReadsUnsaved.length > 0}
        confirmTestId="tools-enable-reads-confirm"
        dialogTestId="tools-enable-reads-dialog"
      >
        {enableReadsEligible.length > 0 && (
          <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-5 font-mono text-xs">
            {enableReadsEligible.map((tool) => (
              <li key={tool.id}>{tool.qualifiedName}</li>
            ))}
          </ul>
        )}
        {enableReadsUnsaved.length > 0 && (
          <p className="mt-3 text-sm text-destructive" data-testid="tools-enable-reads-tier-first">
            {t('tools.tierFirst')}: <span className="break-all font-mono text-xs">{enableReadsUnsaved.map((tool) => tool.qualifiedName).join(', ')}</span>
          </p>
        )}
        {enableReadsSkippedForReview > 0 && (
          <p className="mt-3 text-xs text-muted-foreground">
            {t('tools.enableReadsConfirmSkipped', { count: enableReadsSkippedForReview })}
          </p>
        )}
      </ConfirmDialog>

      {canChange && bar}
      {enableSelectedDialog}
      {canChange && <p aria-live="polite" className="sr-only">{selection.announcement}</p>}
      {canChange && (
        <p role="status" className="sr-only" data-testid="tools-tier-status">
          {tierStatus}
        </p>
      )}

      <ListSortSelect
        {...list.sortSelect}
        className="sm:hidden"
        options={columns.map(({ sortKey, label }) => ({ key: sortKey, label }))}
      />
      <ResponsiveTable
        table={
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                {canChange && (
                  <th className="w-10 p-2">
                    {selectAll('tools-select-all')}
                  </th>
                )}
                <SortableTh {...list.column('name', t('tools.name'))} className="p-2" />
                {isOpenapi && <SortableTh {...list.column('method', t('tools.method'))} className="p-2" />}
                {isOpenapi && <SortableTh {...list.column('path', t('tools.path'))} className="p-2" />}
                <th className="p-2">{t('tools.description')}</th>
                <SortableTh {...list.column('proposed', t('tools.proposedTier'))} className="p-2" />
                <SortableTh {...list.column('tier', t('tools.tier'))} className="p-2" />
                <th className="p-2">{t('tools.flags')}</th>
                <SortableTh {...list.column('enabled', t('tools.enabled'))} className={cn('p-2', STICKY_ENABLED)} />
                <th className={cn('p-2', STICKY_ACTIONS)}>{t('tools.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((tool) => {
                const op = isOpenapi ? operationOf(tool) : null;
                return (
                <tr key={tool.id} data-testid={`tool-row-${tool.id}`} data-focus-row={tool.id} className="border-t">
                  {canChange && <td className="p-2">{selectBox(tool)}</td>}
                  <td className="min-w-40 break-all p-2 font-mono text-xs">{tool.qualifiedName}</td>
                  {isOpenapi && (
                    <td className="p-2 text-xs font-medium" data-testid={`tool-row-${tool.id}-method`}>{op?.method ?? ''}</td>
                  )}
                  {isOpenapi && (
                    <td
                      className="max-w-[16rem] truncate p-2 font-mono text-xs"
                      title={op?.path}
                      data-testid={`tool-row-${tool.id}-path`}
                    >
                      {op?.path ?? ''}
                    </td>
                  )}
                  <td className="max-w-24 truncate p-2 xl:max-w-xs" title={tool.description}>{tool.description}</td>
                  <td className="p-2" data-testid={`tool-row-${tool.id}-proposed`}>{tool.proposedTier}</td>
                  <td className="p-2">{tierSelect(tool)}</td>
                  <td className="p-2">{flags(tool)}</td>
                  <td data-stays className={cn('p-2', STICKY_ENABLED)}>{enabledSwitch(tool)}</td>
                  <td className={cn('p-2', STICKY_ACTIONS)}>{testButton(tool)}</td>
                </tr>
                );
              })}
            </tbody>
          </table>
        }
        cards={
          <>
            {canChange && (
              <label className="flex items-center gap-2 px-1 text-sm">
                {selectAll('tools-select-all-cards')}
                {t('common:list.selection.selectPage')}
              </label>
            )}
            {list.pageRows.map((tool) => (
              <DataCard key={tool.id} rowId={tool.id}>
                <div className="space-y-2">
                  <div className="flex items-start gap-2">
                    {canChange && selectBox(tool, 'card')}
                    <p className="min-w-0 break-all font-mono text-xs">{tool.qualifiedName}</p>
                  </div>
                  {isOpenapi && operationOf(tool) && (
                    <p className="break-all font-mono text-xs text-muted-foreground">
                      {operationOf(tool)?.method} {operationOf(tool)?.path}
                    </p>
                  )}
                  <p className="text-sm text-muted-foreground">{tool.description}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    {tierSelect(tool, 'card')}
                    {enabledSwitch(tool, 'card')}
                    {testButton(tool, 'card')}
                  </div>
                  {offersTest(tool) && testOffReason(tool) !== null && (
                    <p id={`${baseId}-test-off-${tool.id}`} data-testid={`tool-card-${tool.id}-test-off`} className="text-xs text-muted-foreground">
                      {testOffReason(tool)}
                    </p>
                  )}
                  {flags(tool, 'card')}
                </div>
              </DataCard>
            ))}
          </>
        }
      />
      {list.pager && <ListPager {...list.pager} />}
    </div>
  );
}
