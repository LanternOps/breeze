import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { useMayChange } from '../settings/PermissionFieldset';
import { handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { ResponsiveTable, DataCard } from '../shared/ResponsiveTable';
import { ListPager } from '../shared/list/ListPager';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { SortableTh } from '../shared/SortableTh';
import { useSortedPages } from '../settings/useSortedPages';
import { Switch } from '../pam/ui';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { bulkTools, patchSourceTool, type ToolSourceKind, type ToolSourceToolDto, type ToolTier } from './api';
import { isUnusable, operationOf } from './toolUsable';
import { useEnableSelected, withTool, type UpdateTools } from './useEnableSelected';

const TIERS: ToolTier[] = [1, 2, 3];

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
  /** Takes what an answer says about the tools into the list, before it is read again. */
  updateTools?: UpdateTools;
  onChanged: () => void;
  onTest: (tool: ToolSourceToolDto) => void;
}) {
  const { t } = useTranslation('toolSources');
  const mayTest = useMayChange('external_tools', 'use');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingEnableReads, setConfirmingEnableReads] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const isOpenapi = kind === 'openapi';
  const { selection, bar, dialog: enableSelectedDialog } = useEnableSelected({ sourceId, tools, updateTools, onChanged });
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
  const pageState = selection.pageState(list.pageRows);

  const selectBox = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => {
    const reason = selection.selectableReason(tool);
    return (
      <input
        type="checkbox"
        data-testid={`tool-${surface}-${tool.id}-select`}
        aria-label={t('common:list.selection.selectRow', { name: tool.qualifiedName })}
        title={reason ?? undefined}
        disabled={reason !== null}
        checked={selection.isSelected(tool.id)}
        onChange={(event) => selection.toggleRow(tool, { shiftKey: (event.nativeEvent as MouseEvent).shiftKey, pageRows: list.pageRows })}
      />
    );
  };

  const patch = async (tool: ToolSourceToolDto, body: { tier?: ToolTier; enabled?: boolean }) => {
    setBusyId(tool.id);
    try {
      const saved = await runClientAction(() => patchSourceTool(fetchWithAuth, sourceId, tool.id, body), {
        errorFallback: t('toasts.toolUpdateFailed'),
        successMessage: t('toasts.toolUpdated'),
      });
      if (saved) updateTools?.(withTool(saved));
      onChanged();
    } catch (err) {
      handleActionError(err, t('toasts.toolUpdateFailed'));
    } finally {
      setBusyId(null);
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
  const tierSelect = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => (
    <select
      data-testid={`tool-${surface}-${tool.id}-tier`}
      aria-label={t('tools.tier')}
      className="h-8 rounded-md border bg-background px-1.5 text-sm"
      value={tool.tier}
      disabled={!canChange || tool.removedAt !== null || busyId === tool.id}
      onChange={(e) => void patch(tool, { tier: Number(e.target.value) as ToolTier })}
    >
      {TIERS.map((tier) => (
        <option key={tier} value={tier}>
          {/* i18n-dynamic: TIERS is a literal tuple in this file. */}
          {t(/* i18n-dynamic */ `tools.tier${tier}`)}
        </option>
      ))}
    </select>
  );

  const enabledSwitch = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') => (
    <Switch
      checked={tool.enabled}
      testId={`tool-${surface}-${tool.id}-enabled`}
      ariaLabel={t('tools.enabled')}
      // Turning a still-reviewNeeded tool ON from its own switch would send a
      // bare { enabled: true }, which the API now refuses — the tier select
      // is the review (clears reviewNeeded server-side). Turning one OFF is
      // never gated. Mirrors the server contract in patchSourceTool.
      disabled={!canChange || isUnusable(tool) || busyId === tool.id || (tool.reviewNeeded && !tool.enabled)}
      onToggle={() => void patch(tool, { enabled: !tool.enabled })}
    />
  );

  const testButton = (tool: ToolSourceToolDto, surface: 'row' | 'card' = 'row') =>
    mayTest && tool.tier === 1 && !isUnusable(tool) ? (
      <button
        type="button"
        data-testid={`tool-${surface}-${tool.id}-test`}
        className="h-8 rounded-md border px-2 text-sm"
        onClick={() => onTest(tool)}
      >
        {t('tools.test')}
      </button>
    ) : null;

  const selectAll = (testId: string) => (
    <input
      type="checkbox"
      data-testid={testId}
      aria-label={t('common:list.selection.selectPage')}
      checked={pageState === 'all'}
      ref={(input) => { if (input) input.indeterminate = pageState === 'some'; }}
      onChange={() => selection.togglePage(list.pageRows)}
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
    <div className={`space-y-3 ${canChange && bar ? 'pb-20 sm:pb-0' : ''}`}>
      {canChange && <div className="flex justify-end gap-2">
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
        confirmDisabled={enableReadsEligible.length === 0}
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
        {enableReadsSkippedForReview > 0 && (
          <p className="mt-3 text-xs text-muted-foreground">
            {t('tools.enableReadsConfirmSkipped', { count: enableReadsSkippedForReview })}
          </p>
        )}
      </ConfirmDialog>

      {canChange && bar}
      {enableSelectedDialog}
      {canChange && <p aria-live="polite" className="sr-only">{selection.announcement}</p>}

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
                <SortableTh {...list.column('enabled', t('tools.enabled'))} className="p-2" />
                <th className="p-2">{t('tools.flags')}</th>
                <th className="p-2">{t('tools.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((tool) => {
                const op = isOpenapi ? operationOf(tool) : null;
                return (
                <tr key={tool.id} data-testid={`tool-row-${tool.id}`} className="border-t">
                  {canChange && <td className="p-2">{selectBox(tool)}</td>}
                  <td className="p-2 font-mono text-xs">{tool.qualifiedName}</td>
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
                  <td className="max-w-xs truncate p-2" title={tool.description}>{tool.description}</td>
                  <td className="p-2" data-testid={`tool-row-${tool.id}-proposed`}>{tool.proposedTier}</td>
                  <td className="p-2">{tierSelect(tool)}</td>
                  <td className="p-2">{enabledSwitch(tool)}</td>
                  <td className="p-2">{flags(tool)}</td>
                  <td className="p-2">{testButton(tool)}</td>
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
              <DataCard key={tool.id}>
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
                  <div className="flex items-center gap-2">
                    {tierSelect(tool, 'card')}
                    {enabledSwitch(tool, 'card')}
                    {testButton(tool, 'card')}
                  </div>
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
