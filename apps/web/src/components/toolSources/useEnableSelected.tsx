import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, handleActionError } from '../../lib/runAction';
import { runClientAction } from '../../lib/runClientAction';
import { formatNumber } from '../../lib/i18n/format';
import { orgScopeStamp } from '../../lib/orgScopeStamp';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { BulkBar, gateBulkAction, useListSelection, type ListSelectionApi, type ObjectAction } from '../shared/list';
import { showBulkResult } from '../shared/list/bulkResultToast';
import { listSourceTools, patchSourceTool, type ToolSourceToolDto } from './api';
import { isUnusable, operationOf } from './toolUsable';

const byId = (tool: ToolSourceToolDto) => tool.id;

export type UpdateTools = (change: (tools: ToolSourceToolDto[]) => ToolSourceToolDto[]) => void;
/** The list with one tool as the server just answered it. */
export const withTool = (saved: ToolSourceToolDto) => (tools: ToolSourceToolDto[]): ToolSourceToolDto[] =>
  tools.map((tool) => (tool.id === saved.id ? saved : tool));

/** A changed question takes no answer for this long, so that a double click cannot answer it unread. */
const SETTLE_MS = 700;

type Unsent = 'left' | 'signedOut';
interface Outcome { id: string; outcome: 'succeeded' | 'failed' | 'skipped'; code?: Unsent }

interface Question {
  tools: ToolSourceToolDto[];
  /** What somebody else changed since the question was asked, one line per tool. */
  changes: Array<{ id: string; name: string; text: string }>;
  /** The tools could not be read again before the first request. */
  unread?: boolean;
}

/**
 * Selecting discovered tools and enabling the selected ones: one question for
 * all of them, then the request of a row's own switch for each. Only a tool
 * that the server would enable can be ticked. The server takes no condition
 * with the request, so the tools are read again just before the first one: if
 * a chosen tool is no longer what the question said, the question is asked anew.
 */
export function useEnableSelected({ sourceId, tools, updateTools, onChanged }: {
  sourceId: string;
  tools: ToolSourceToolDto[];
  updateTools?: UpdateTools;
  onChanged: () => void;
}): { selection: ListSelectionApi<ToolSourceToolDto, never>; bar: JSX.Element | null; dialog: JSX.Element } {
  const { t } = useTranslation('toolSources');
  /** The tools the question was asked for, also when the list changes under it. */
  const [question, setQuestion] = useState<Question | null>(null);
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState(false);
  const running = useRef(false);
  /** The source on the page; null once the page is left. */
  const onPage = useRef<string | null>(null);
  useEffect(() => {
    onPage.current = sourceId;
    return () => { onPage.current = null; };
  }, [sourceId]);
  useEffect(() => {
    if (!settling) return undefined;
    const timer = setTimeout(() => setSettling(false), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling]);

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

  const tierName = (tool: ToolSourceToolDto) => t(/* i18n-dynamic */ `tools.tier${tool.tier}`);
  /** What the question no longer says rightly about a tool, or null. */
  const changeOf = (was: ToolSourceToolDto, now: ToolSourceToolDto | undefined): string | null => {
    if (!now || isUnusable(now)) return t('tools.enableSelectedChange.gone');
    const parts = [
      now.tier !== was.tier ? `${tierName(was)} → ${tierName(now)}` : null,
      now.revision !== was.revision ? t('tools.enableSelectedChange.definition') : null,
      now.reviewNeeded ? t('tools.enableSelectedChange.review') : null,
    ].filter((part) => part !== null);
    return parts.length > 0 ? parts.join(', ') : null;
  };

  const report = (chosen: ToolSourceToolDto[], results: Outcome[], unsent: Unsent | null, firstError: unknown) => {
    const count = (outcome: Outcome['outcome']) => results.filter((r) => r.outcome === outcome).length;
    const succeeded = count('succeeded');
    const failed = count('failed');
    if (failed === chosen.length) {
      // Nothing changed, and the server says why.
      if (firstError instanceof ActionError) showToast({ type: 'error', message: firstError.message });
      else handleActionError(firstError, t('toasts.toolUpdateFailed'));
      return;
    }
    if (unsent === 'signedOut' && succeeded === 0) return; // nothing to tell; the auth redirect handles it
    const left = chosen.slice(results.length).map((tool): Outcome => ({ id: tool.id, outcome: 'skipped', code: unsent ?? undefined }));
    showBulkResult<Unsent>(
      {
        total: chosen.length, succeeded, unchanged: 0, skipped: left.length, failed,
        skippedReasons: unsent ? { [unsent]: left.length } : {}, results: [...results, ...left],
      },
      { left: t('tools.enableSelectedUnsent.left'), signedOut: t('tools.enableSelectedUnsent.signedOut') },
      { action: 'enabled', nameOf: (id) => chosen.find((tool) => tool.id === id)?.qualifiedName },
    );
  };

  const enable = async (chosen: ToolSourceToolDto[]) => {
    const scope = orgScopeStamp();
    const stillHere = () => onPage.current === sourceId && orgScopeStamp() === scope;

    let now: ToolSourceToolDto[];
    try {
      now = await listSourceTools(fetchWithAuth, sourceId);
    } catch (err) {
      if (!stillHere()) return report(chosen, [], 'left', null);
      if (err instanceof ActionError && err.status === 401) return setQuestion(null); // auth redirect handles it
      return setQuestion({ tools: chosen, changes: [], unread: true });
    }
    if (!stillHere()) return report(chosen, [], 'left', null);
    const present = new Map(now.map((tool) => [tool.id, tool]));
    const changes = chosen.flatMap((was) => {
      const text = changeOf(was, present.get(was.id));
      return text ? [{ id: was.id, name: was.qualifiedName, text }] : [];
    });
    if (changes.length > 0) {
      updateTools?.(() => now);
      setSettling(true);
      return setQuestion({ tools: chosen.flatMap((was) => present.get(was.id) ?? []).filter((tool) => verdict(tool) === true), changes });
    }

    const results: Outcome[] = [];
    let firstError: unknown;
    let unsent: Unsent | null = null;
    for (const tool of chosen) {
      if (!stillHere()) { unsent = 'left'; break; }
      try {
        const saved = await runClientAction(() => patchSourceTool(fetchWithAuth, sourceId, tool.id, { enabled: true }), {
          errorFallback: t('toasts.toolUpdateFailed'),
          // One toast for all of them, in `report`.
          suppressErrorToast: () => true,
        });
        results.push({ id: tool.id, outcome: 'succeeded' });
        // At once: the read after the last request may fail.
        if (saved && stillHere()) updateTools?.(withTool(saved));
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) { unsent = 'signedOut'; break; }
        firstError ??= err;
        results.push({ id: tool.id, outcome: 'failed' });
      }
    }
    report(chosen, results, unsent, firstError);
    if (!stillHere()) return;
    setQuestion(null);
    // Also after a refusal: the tool may have changed since the list was read.
    if (unsent !== 'signedOut') onChanged();
  };

  const confirm = async () => {
    if (!question || running.current || settling) return;
    running.current = true;
    setBusy(true);
    try {
      await enable(question.tools);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const enableAction: ObjectAction<ToolSourceToolDto, never> = {
    id: 'enable',
    label: t('tools.enableSelected'),
    appliesTo: verdict,
    run: async () => setQuestion({ tools: selected, changes: [] }),
    surfaces: ['bulk'],
  };
  const count = selection.selectedCount;
  const asked = question?.tools ?? [];
  const acts = asked.filter((tool) => tool.tier !== 1);
  const reads = asked.filter((tool) => tool.tier === 1);
  /** The tool's name, with the call behind it where the source tells it. */
  const nameOf = (tool: ToolSourceToolDto) => {
    const op = operationOf(tool);
    return (
      <>
        <span className="break-all font-mono">{tool.qualifiedName}</span>
        {op && <span className="break-all font-mono text-muted-foreground"> {op.method} {op.path}</span>}
      </>
    );
  };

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
        open={question !== null}
        onClose={() => { if (!busy) setQuestion(null); }}
        onConfirm={() => void confirm()}
        title={question && asked.length === 0 ? t('tools.enableSelected') : t('tools.enableSelectedTitle', { count: asked.length })}
        message={question && asked.length === 0 ? t('tools.enableSelectedNoneLeft') : t('tools.enableSelectedMessage')}
        confirmLabel={t('tools.enableSelected')}
        variant="warning"
        isLoading={busy}
        confirmDisabled={asked.length === 0 || settling}
        dialogTestId="tools-enable-selected-dialog"
        confirmTestId="tools-enable-selected-confirm"
      >
        <div className="max-h-64 space-y-3 overflow-y-auto text-sm">
          {question?.unread && (
            <p role="alert" className="text-destructive" data-testid="tools-enable-selected-unread">{t('tools.enableSelectedUnread')}</p>
          )}
          {question && question.changes.length > 0 && (
            <div role="alert" className="rounded-md bg-warning/10 p-2 text-warning-ink" data-testid="tools-enable-selected-changed">
              <p className="font-medium">{t('tools.enableSelectedChanged')}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-xs">
                {question.changes.map((change) => (
                  <li key={change.id}><span className="break-all font-mono">{change.name}</span>: {change.text}</li>
                ))}
              </ul>
            </div>
          )}
          {acts.length > 0 && (
            <div data-testid="tools-enable-selected-acts">
              <p className="font-medium">{t('tools.enableSelectedActs', { count: acts.length })}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-xs">
                {acts.map((tool) => (
                  <li key={tool.id}>
                    {nameOf(tool)}{' '}
                    <span className="text-foreground/70 dark:text-muted-foreground">{tierName(tool)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {reads.length > 0 && (
            <div data-testid="tools-enable-selected-reads">
              <p className="font-medium">{t('tools.enableSelectedReads', { count: reads.length })}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-xs">
                {reads.map((tool) => <li key={tool.id}>{nameOf(tool)}</li>)}
              </ul>
              <p className="mt-2 text-xs text-muted-foreground">{t('tools.enableSelectedUnchecked')}</p>
            </div>
          )}
        </div>
      </ConfirmDialog>
    ),
  };
}
