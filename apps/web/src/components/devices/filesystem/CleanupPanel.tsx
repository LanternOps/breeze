/**
 * Select → confirm → execute → report, inside the tab (spec §8, §2 defect 4).
 *
 * The behaviour this replaces put Execute in File Manager, where it re-derived
 * candidates from whatever snapshot was newest and posted no `cleanupRunId` —
 * the exact race the API's pinning exists to prevent. Here the pinned run id
 * comes from the preview this panel was handed, and the selection is cleared
 * whenever that run changes, so a click can only ever delete paths from the
 * candidate set the operator actually looked at.
 *
 * The result panel reports all outcome buckets even at zero and renders
 * failures amber. A partial failure in a green box (the old File Manager
 * behaviour) reads as success at a glance.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { listRowSelection, type TickLimit } from '@/components/shared/list/rowSelection';
import { SelectPageBox, SelectRowBox } from '@/components/shared/list/SelectBoxes';
import { useListSelection } from '@/components/shared/list/useListSelection';
import { showToast } from '@/components/shared/Toast';
import { ActionError, runAction } from '@/lib/runAction';
import { formatNumber } from '@/lib/i18n/format';
import { fetchWithAuth } from '@/stores/auth';
import '@/lib/i18n';
import {
  CLEANUP_ACTION_STATUSES,
  formatBytes,
  selectedBytes,
  summariseActionStatuses,
  type CleanupCandidate,
  type CleanupExecuteResult,
  type FilesystemCleanupPreview,
} from './filesystemTabUtils';

const CONFIRM_PATH_PREVIEW_LIMIT = 10;

/**
 * Mirrors `cleanupExecuteBodySchema`'s `.max(200)` in
 * apps/api/src/routes/devices/filesystem.ts (#7469). One pinned run accepts
 * exactly ONE execute (atomic `previewed` -> `running` claim), so the UI cannot
 * batch; it must never build a selection the API will always refuse.
 */
export const MAX_CLEANUP_EXECUTE_PATHS = 200;

const RESULT_LABEL_KEYS: Record<(typeof CLEANUP_ACTION_STATUSES)[number], string> = {
  completed: 'deviceFilesystemTab.resultCompleted',
  failed: 'deviceFilesystemTab.resultFailures',
  partial: 'deviceFilesystemTab.resultPartial',
  skipped_locked: 'deviceFilesystemTab.resultSkippedLocked',
  rejected: 'deviceFilesystemTab.resultRejected',
  skipped_budget: 'deviceFilesystemTab.resultSkippedBudget',
};

/** Refusals of the preview itself: it ran already, is too old or is gone. Only a new one helps. */
const PREVIEW_OVER: ReadonlySet<number> = new Set([400, 404, 409]);

const candidatePath = (candidate: CleanupCandidate) => candidate.path;

type Props = {
  deviceId: string;
  /** What the confirm dialog names as the target, e.g. `C:\` or `/`. */
  volumeLabel: string;
  preview: FilesystemCleanupPreview | null;
  onExecuted: (scanPath: string) => void;
};

export default function CleanupPanel({ deviceId, volumeLabel, preview, onExecuted }: Props) {
  const { t } = useTranslation('devices');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<CleanupExecuteResult | null>(null);
  /** The server takes this preview no more, without having run it here. */
  const [refused, setRefused] = useState(false);
  const spent = result !== null || refused;

  const pinnedRunId = preview?.cleanupRunId ?? null;

  // Execute can outlive the selected volume or pinned preview. Reject both
  // success and failure continuations from an earlier scope.
  const executeScopeRef = useRef<object | null>(null);
  useEffect(() => {
    executeScopeRef.current = {};
    setExecuting(false);
    return () => { executeScopeRef.current = null; };
  }, [deviceId, pinnedRunId, preview?.scanPath]);

  useEffect(() => {
    setResult(null);
    setRefused(false);
    setConfirmOpen(false);
  }, [pinnedRunId]);

  const sortedCandidates = useMemo<CleanupCandidate[]>(
    () => [...(preview?.candidates ?? [])].sort((a, b) => b.sizeBytes - a.sizeBytes),
    [preview],
  );

  const byCategory = useMemo(() => {
    const map = new Map<string, CleanupCandidate[]>();
    for (const candidate of sortedCandidates) {
      const list = map.get(candidate.category) ?? [];
      list.push(candidate);
      map.set(candidate.category, list);
    }
    return map;
  }, [sortedCandidates]);

  const presentPaths = useMemo(() => new Set(sortedCandidates.map(candidatePath)), [sortedCandidates]);
  // A new preview pins a NEW run and a new candidate set. Carrying a stale
  // selection across that would submit paths from a different pinned plan,
  // which the API would reject — but the user would have been shown a
  // confirm dialog listing them as if they were about to be deleted.
  const selection = useListSelection<CleanupCandidate>({
    getRowId: candidatePath,
    isSelectable: () => !spent || { reason: t('deviceFilesystemTab.cleanupPreviewRequired') },
    resetKey: pinnedRunId ?? '',
    presentIds: presentPaths,
  });
  const { isSelected, clear: clearSelection } = selection;

  // The button, the question and the request all speak of these files.
  const chosen = sortedCandidates.filter((c) => isSelected(c.path));
  const selectedPaths = chosen.map(candidatePath);
  const selectedByteTotal = selectedBytes(chosen, new Set(selectedPaths));
  const atSelectionLimit = selectedPaths.length >= MAX_CLEANUP_EXECUTE_PATHS;

  // Candidates are size-sorted, so a capped select-all keeps the largest.
  const limit: TickLimit<CleanupCandidate> = {
    max: MAX_CLEANUP_EXECUTE_PATHS,
    reason: t('deviceFilesystemTab.selectionLimit', { max: MAX_CLEANUP_EXECUTE_PATHS }),
    of: sortedCandidates,
  };
  const ticksOf = (rows: CleanupCandidate[]) =>
    listRowSelection(selection, { rows, getRowId: candidatePath, rowLabel: candidatePath, limit });
  const ticks = ticksOf(sortedCandidates);

  const execute = async () => {
    if (!pinnedRunId || !preview || selectedPaths.length === 0) return;
    const executedScanPath = preview.scanPath;
    const scope = executeScopeRef.current;
    const isCurrent = () => scope !== null && executeScopeRef.current === scope;
    setExecuting(true);
    try {
      const data = await runAction<CleanupExecuteResult>({
        request: () => fetchWithAuth(`/devices/${deviceId}/filesystem/cleanup-execute`, {
          method: 'POST',
          body: JSON.stringify({ cleanupRunId: pinnedRunId, paths: selectedPaths }),
        }),
        errorFallback: t('deviceFilesystemTab.cleanupFailed'),
        // The API answers 409 with a machine token in `error` and no `code`,
        // so without this the operator is shown "preview_expired" verbatim.
        friendly: (code, _message, body) => {
          if (code === 'agent_update_required') return t('deviceFilesystemTab.errorAgentUpdateRequired', { minAgentVersion: (body as { data?: { minAgentVersion?: string } })?.data?.minAgentVersion ?? '—' });
          if (code === 'cleanup_run_required') return t('deviceFilesystemTab.errorCleanupRunRequired');
          if (code === 'volume_required') return t('deviceFilesystemTab.errorVolumeRequired');
          if (code === 'cleanup_dispatch_failed' || code === 'cleanup_finalize_failed') return t('deviceFilesystemTab.cleanupFailed');
          if (code === 'preview_expired') return t('deviceFilesystemTab.errorPreviewExpired');
          if (code === 'run_not_previewed') return t('deviceFilesystemTab.errorRunNotPreviewed');
          return undefined;
        },
        parseSuccess: (body) => (body as { data: CleanupExecuteResult }).data,
      });
      if (!isCurrent()) return;
      const hasFailures = data.status === 'failed' || data.actions.some(a => a.status !== 'completed');
      showToast({ type: hasFailures ? 'error' : 'success', message: hasFailures
        ? t('deviceFilesystemTab.cleanupFailed')
        : t('deviceFilesystemTab.cleanupFinished', { size: formatBytes(data.bytesReclaimed) }) });
      setConfirmOpen(false);
      setResult(data);
      clearSelection();
      onExecuted(executedScanPath);
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('deviceFilesystemTab.cleanupFailed') });
      }
      if (err instanceof ActionError) {
        const body = err.body as { error?: string; code?: string; data?: CleanupExecuteResult } | undefined;
        if (body?.data && Array.isArray(body.data.actions)) {
          setResult({ ...body.data, status: 'failed' });
          clearSelection();
          onExecuted(executedScanPath);
        } else if (PREVIEW_OVER.has(err.status) && body?.error !== 'agent_update_required') {
          setRefused(true);
          clearSelection();
        }
      }
      // A nonterminal request failure can still be retried.
      setConfirmOpen(false);
    } finally {
      if (isCurrent()) setExecuting(false);
    }
  };

  if (!preview) {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="cleanup-panel">
        <h4 className="font-semibold">{t('deviceFilesystemTab.cleanupTitle')}</h4>
        <p className="mt-2 text-sm text-muted-foreground">
          {t('deviceFilesystemTab.cleanupPreviewRequired')}
        </p>
      </div>
    );
  }

  const counts = result ? summariseActionStatuses(result.actions) : null;
  const failures = result?.actions.filter((a) => a.status === 'failed' || a.status === 'partial') ?? [];

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs" data-testid="cleanup-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h4 className="font-semibold">{t('deviceFilesystemTab.cleanupTitle')}</h4>
        <div className="flex items-center gap-3">
          {/* Issue #6376: the panel stated only what was ticked, so the size the
              preview actually offered was invisible. */}
          <span className="text-sm text-muted-foreground" data-testid="cleanup-preview-summary">
            {t('deviceFilesystemTab.previewSummary', {
              count: sortedCandidates.length,
              size: formatBytes(preview.estimatedBytes),
            })}
          </span>
          <span className="text-sm text-muted-foreground" data-testid="cleanup-selection-summary">
            {t('deviceFilesystemTab.selectionSummary', {
              count: selectedPaths.length,
              size: formatBytes(selectedByteTotal),
            })}
          </span>
          <button
            type="button"
            data-testid="cleanup-execute"
            onClick={() => setConfirmOpen(true)}
            disabled={selectedPaths.length === 0 || executing || spent || !pinnedRunId}
            className="inline-flex items-center gap-1.5 rounded-md bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
          >
            {executing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            {t('deviceFilesystemTab.executeSelected', { count: selectedPaths.length })}
          </button>
        </div>
      </div>

      {spent && (
        <p className="mt-3 text-sm text-muted-foreground" data-testid="cleanup-needs-preview">
          {t('deviceFilesystemTab.cleanupPreviewRequired')}
        </p>
      )}

      {(atSelectionLimit || sortedCandidates.length > MAX_CLEANUP_EXECUTE_PATHS) && (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="cleanup-selection-limit">
          {t('deviceFilesystemTab.selectionLimit', { max: MAX_CLEANUP_EXECUTE_PATHS })}
        </p>
      )}

      <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {preview.categories.map((category) => {
          const rows = byCategory.get(category.category) ?? [];
          // At the cap a category can never be fully ticked, so the button must
          // still offer Clear (otherwise it is a silent no-op, review finding).
          const categoryTicks = ticksOf(rows);
          const allOn = categoryTicks.pageState === 'all' || (atSelectionLimit && categoryTicks.pageState === 'some');
          return (
            <div
              key={category.category}
              data-testid={`cleanup-category-${category.category}`}
              className="rounded-md border bg-muted/20 p-3"
            >
              <p className="text-sm font-medium">
                {/* i18n-dynamic: the category comes from the agent payload. */}
                {t(/* i18n-dynamic */ `deviceFilesystemTab.categories.${category.category}`, {
                  defaultValue: category.category,
                })}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {formatNumber(category.count)} · {formatBytes(category.estimatedBytes)}
              </p>
              <button
                type="button"
                data-testid={`cleanup-category-select-all-${category.category}`}
                onClick={categoryTicks.onTogglePage}
                disabled={spent}
                className="mt-2 text-xs font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:no-underline"
              >
                {allOn
                  ? t('deviceFilesystemTab.clearCategory')
                  : t('deviceFilesystemTab.selectAllInCategory')}
              </button>
            </div>
          );
        })}
      </div>

      <div className="mt-4 overflow-hidden rounded-md border">
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-2 border-b bg-muted/30 px-3 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          <SelectPageBox
            selection={ticks}
            testId="cleanup-select-all"
            label={t('common:list.selection.selectAll')}
            hideLabel
            disabled={spent || sortedCandidates.length === 0}
          />
          <span>{t('deviceFilesystemTab.columnPath')}</span>
          <span className="text-right">{t('deviceFilesystemTab.columnSize')}</span>
        </div>
        <span role="status" className="sr-only">{selection.announcement}</span>
        <div className="max-h-96 overflow-auto">
          {sortedCandidates.length === 0 && (
            <p className="px-3 py-4 text-sm text-muted-foreground" data-testid="cleanup-no-candidates">
              {t('deviceFilesystemTab.noCandidatesAvailable')}
            </p>
          )}
          {sortedCandidates.map((candidate) => (
            <label
              key={candidate.path}
              data-testid={`cleanup-candidate-${candidate.path}`}
              data-path={candidate.path}
              className="grid cursor-pointer select-none grid-cols-[auto_1fr_auto] items-center gap-2 px-3 py-1.5 text-sm hover:bg-muted/40"
            >
              <SelectRowBox
                row={candidate}
                id={candidate.path}
                selection={ticks}
                testId={`cleanup-candidate-checkbox-${candidate.path}`}
              />
              <span className="truncate">{candidate.path}</span>
              <span className="shrink-0 whitespace-nowrap text-right font-medium tabular-nums">
                {formatBytes(candidate.sizeBytes)}
              </span>
            </label>
          ))}
        </div>
      </div>

      {result && counts && (
        <div className="mt-4 rounded-md border p-3" data-testid="cleanup-result">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t(/* i18n-dynamic */ result.status === 'failed' ? 'deviceFilesystemTab.cleanupFailed' : 'deviceFilesystemTab.resultTitle')}
          </p>
          <p className="mt-1 text-sm font-medium">
            {t('deviceFilesystemTab.resultReclaimed')}: {formatBytes(result.bytesReclaimed)}
          </p>
          <div className="mt-2 grid gap-2 sm:grid-cols-4">
            {CLEANUP_ACTION_STATUSES.filter((status) => status !== 'failed').map((status) => (
              <div key={status} className="rounded bg-muted/20 px-2 py-1.5 text-xs">
                <span className="text-muted-foreground">{t(/* i18n-dynamic */ RESULT_LABEL_KEYS[status])}</span>
                <span className="ml-1 font-medium" data-testid={`cleanup-count-${status}`}>
                  {formatNumber(counts[status])}
                </span>
              </div>
            ))}
          </div>
          {failures.length > 0 && (
            <div
              data-testid="cleanup-failures"
              className="mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
            >
              <p className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-3.5 w-3.5" />
                {t('deviceFilesystemTab.resultFailures')} ({formatNumber(failures.length)})
              </p>
              <ul className="mt-1 space-y-0.5">
                {failures.map((action) => (
                  <li key={action.path} className="truncate">
                    {action.path}
                    {action.error ? ` — ${action.error}` : ''}
                    {action.failedChildren?.map((child) => <div key={child}>{child}</div>)}
                    {!!action.skippedLinkCount && <div>{t('deviceFilesystemTab.resultSkippedLinks', { count: action.skippedLinkCount })}</div>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        // The files are being deleted: the question stays until the answer is there.
        onClose={() => { if (!executing) setConfirmOpen(false); }}
        onConfirm={() => { void execute(); }}
        variant="destructive"
        isLoading={executing}
        dialogTestId="cleanup-confirm-dialog"
        confirmTestId="cleanup-confirm-button"
        title={t('deviceFilesystemTab.confirmTitle')}
        message={t('deviceFilesystemTab.confirmMessage', {
          count: selectedPaths.length,
          size: formatBytes(selectedByteTotal),
          volume: volumeLabel,
        })}
        confirmLabel={t('deviceFilesystemTab.confirmLabel')}
      >
        <div className="mt-3 rounded-md border bg-muted/20 p-2 text-xs">
          <p className="font-medium">
            {t('deviceFilesystemTab.confirmPathsHeading', {
              shown: Math.min(CONFIRM_PATH_PREVIEW_LIMIT, selectedPaths.length),
              total: selectedPaths.length,
            })}
          </p>
          <ul className="mt-1 space-y-0.5">
            {selectedPaths.slice(0, CONFIRM_PATH_PREVIEW_LIMIT).map((path) => (
              <li key={path} data-testid={`cleanup-confirm-path-${path}`} className="truncate">
                {path}
              </li>
            ))}
          </ul>
          {/* Spec §13 #2: pinning a path does not pin its contents. A
              contentsOnly trash target deletes whatever is in the bin when the
              command runs, which can be more than the preview listed — say so
              here rather than letting the operator infer a frozen list. */}
          <p className="mt-2 text-muted-foreground" data-testid="cleanup-confirm-contents-note">
            {t('deviceFilesystemTab.confirmContentsNote')}
          </p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
