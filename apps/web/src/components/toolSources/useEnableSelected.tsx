import { useMemo, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { formatNumber } from '../../lib/i18n/format';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { BulkBar, gateBulkAction, useListSelection, type ListSelectionApi, type ObjectAction } from '../shared/list';
import { showBulkResult } from '../shared/list/bulkResultToast';
import { patchSourceTool, type ToolSourceToolDto } from './api';
import { isUnusable } from './toolUsable';

const byId = (tool: ToolSourceToolDto) => tool.id;

/**
 * Selecting discovered tools and enabling the selected ones: one question for
 * all of them, then the request of a row's own switch for each. Only a tool
 * that the server would enable can be ticked.
 */
export function useEnableSelected({ sourceId, tools, onChanged }: {
  sourceId: string;
  tools: ToolSourceToolDto[];
  onChanged: () => void;
}): { selection: ListSelectionApi<ToolSourceToolDto, never>; bar: JSX.Element | null; dialog: JSX.Element } {
  const { t } = useTranslation('toolSources');
  /** The tools the question was asked for, also when the list changes under it. */
  const [asked, setAsked] = useState<ToolSourceToolDto[] | null>(null);
  const [busy, setBusy] = useState(false);

  const verdict = (tool: ToolSourceToolDto): true | { reason: string } => {
    if (isUnusable(tool)) return { reason: tool.removedAt ? t('tools.removed') : t('tools.notAddressable') };
    if (tool.enabled) return { reason: t('tools.notSelectable.enabled') };
    return tool.reviewNeeded ? { reason: t('tools.notSelectable.review') } : true;
  };
  // A tool that was enabled, or can no longer be, leaves the selection; one that failed stays for another try.
  const selectableIds = useMemo(
    () => new Set(tools.filter((tool) => !isUnusable(tool) && !tool.enabled && !tool.reviewNeeded).map(byId)),
    [tools],
  );
  const selection = useListSelection<ToolSourceToolDto, never>({
    getRowId: byId, isSelectable: verdict, resetKey: sourceId, presentIds: selectableIds,
  });

  // The selection keeps each row as it was when ticked; its risk tier may have been changed since.
  const selected = tools.filter((tool) => selection.isSelected(tool.id));

  const enable = async (chosen: ToolSourceToolDto[]) => {
    setBusy(true);
    const results: Array<{ id: string; outcome: 'succeeded' | 'failed' }> = [];
    let firstError: unknown;
    for (const tool of chosen) {
      try {
        await runClientAction(() => patchSourceTool(fetchWithAuth, sourceId, tool.id, { enabled: true }), {
          errorFallback: t('toasts.toolUpdateFailed'),
          // One toast for all of them, below.
          suppressErrorToast: () => true,
        });
        results.push({ id: tool.id, outcome: 'succeeded' });
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) break; // auth redirect handles it
        firstError ??= err;
        results.push({ id: tool.id, outcome: 'failed' });
      }
    }
    setBusy(false);
    setAsked(null);
    if (results.length < chosen.length) return;
    const failed = results.filter((r) => r.outcome === 'failed').length;
    // Also after a refusal: the tool may have changed since the list was read.
    onChanged();
    if (failed === chosen.length) {
      // Nothing changed, and the server says why.
      if (firstError instanceof ActionError) showToast({ type: 'error', message: firstError.message });
      else handleActionError(firstError, t('toasts.toolUpdateFailed'));
      return;
    }
    showBulkResult<never>(
      { total: chosen.length, succeeded: chosen.length - failed, unchanged: 0, skipped: 0, failed, skippedReasons: {}, results },
      {} as Record<never, string>,
      { action: 'enabled', nameOf: (id) => chosen.find((tool) => tool.id === id)?.qualifiedName },
    );
  };

  const enableAction: ObjectAction<ToolSourceToolDto, never> = {
    id: 'enable',
    label: t('tools.enableSelected'),
    appliesTo: verdict,
    run: async () => setAsked(selected),
    surfaces: ['bulk'],
  };
  const count = selection.selectedCount;
  const acts = (asked ?? []).filter((tool) => tool.tier !== 1);
  const reads = (asked ?? []).filter((tool) => tool.tier === 1);

  return {
    selection,
    bar: count > 0 ? (
      <BulkBar
        selectedLabel={t('common:list.selection.announceSelected', { count, formatted: formatNumber(count) })}
        actions={[enableAction]}
        gateFor={(action) => gateBulkAction(action, { mode: 'ids', rows: new Map(selected.map((tool) => [tool.id, { row: tool, facts: null }])) })}
        onRun={(action) => action.run(selection.targets())}
        onClear={selection.clear}
        testId="tools-bulk"
      />
    ) : null,
    dialog: (
      <ConfirmDialog
        open={asked !== null}
        onClose={() => { if (!busy) setAsked(null); }}
        onConfirm={() => { if (asked) void enable(asked); }}
        title={t('tools.enableSelectedTitle', { count: asked?.length ?? 0 })}
        message={t('tools.enableSelectedMessage')}
        confirmLabel={t('tools.enableSelected')}
        variant="warning"
        isLoading={busy}
        dialogTestId="tools-enable-selected-dialog"
        confirmTestId="tools-enable-selected-confirm"
      >
        <div className="max-h-64 space-y-3 overflow-y-auto text-sm">
          {acts.length > 0 ? (
            <div data-testid="tools-enable-selected-acts">
              <p className="font-medium">{t('tools.enableSelectedActs', { count: acts.length })}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-xs">
                {acts.map((tool) => (
                  <li key={tool.id}>
                    <span className="break-all font-mono">{tool.qualifiedName}</span>{' '}
                    <span className="text-muted-foreground">{tool.tier === 2 ? t('tools.tier2') : t('tools.tier3')}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="font-medium">{t('tools.enableSelectedNoneActs')}</p>
          )}
          {reads.length > 0 && (
            <div data-testid="tools-enable-selected-reads">
              <p>{t('tools.enableSelectedReads', { count: reads.length })}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 font-mono text-xs">
                {reads.map((tool) => <li key={tool.id} className="break-all">{tool.qualifiedName}</li>)}
              </ul>
            </div>
          )}
        </div>
      </ConfirmDialog>
    ),
  };
}
