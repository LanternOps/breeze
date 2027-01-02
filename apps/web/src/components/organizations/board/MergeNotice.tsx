import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UnknownMerge } from '@/components/settings/MergeOrgModal';
import { fetchWithAuth } from '@/stores/auth';

type RunState = 'unknown' | 'notFound' | 'running' | 'done' | 'failed';

/** What the page saw of the merge since its dialog was closed. */
export interface NoticedMerge extends UnknownMerge {
  /** The organization left the list, or it left and is in it again. */
  inList?: 'left' | 'back';
  /** Where the page moved the selection when the selected organization left the list. */
  selectionMovedTo?: string;
}

interface MergeNoticeProps {
  merge: NoticedMerge;
  /** After each check, whatever it found: the list may have changed. */
  onChecked(): void;
  onDismiss(): void;
}

/**
 * A merge that goes on after its dialog was closed without a result. What it
 * says comes from the merge run, not from the list: the organization leaves
 * the list when the merge starts, long before it is done.
 */
export function MergeNotice({ merge, onChecked, onDismiss }: MergeNoticeProps) {
  const { t } = useTranslation('organizations');
  const [state, setState] = useState<RunState>(merge.runNotFound ? 'notFound' : 'unknown');
  const [reason, setReason] = useState<string>();
  const [checking, setChecking] = useState(false);
  const names = { loser: merge.loser.name, survivor: merge.survivor?.name ?? '—' };

  const check = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const response = await fetchWithAuth(`/orgs/organizations/merge-runs/${merge.jobId}`);
      if (response.status === 404) {
        setState('notFound');
        return;
      }
      const run = response.ok ? ((await response.json()) as { state?: string; failedReason?: string } | null) : null;
      if (run?.state === 'completed') setState('done');
      else if (run?.state === 'failed') {
        setReason(run.failedReason);
        setState('failed');
      } else setState(run?.state === 'waiting' || run?.state === 'active' ? 'running' : 'unknown');
    } catch (err) {
      console.warn('[MergeNotice] the progress of the merge could not be read', err);
      setState('unknown');
    } finally {
      setChecking(false);
      onChecked();
    }
  };

  const text = {
    unknown: t('orgBoard.mergeNotice.unknown', names),
    notFound: t('orgBoard.mergeNotice.notFound', names),
    running: t('orgBoard.mergeNotice.running', names),
    done: t('orgBoard.mergeNotice.done', names),
    failed: t('orgBoard.mergeNotice.failed', names),
  }[state];

  const isBack = merge.inList === 'back' && (state === 'failed' || state === 'notFound');

  return (
    <div role="status" data-testid="org-board-merge-notice" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-muted/40 px-3 py-2 text-sm">
      <span>
        {text} {state === 'failed' && reason}
        {isBack && ` ${t('orgBoard.mergeNotice.back', names)}`}
        {isBack && merge.selectionMovedTo && ` ${t('orgBoard.mergeNotice.selectionMoved', { name: merge.selectionMovedTo })}`}
      </span>
      {(state === 'unknown' || state === 'running') && (
        <button
          type="button"
          data-testid="org-board-merge-notice-refresh"
          aria-disabled={checking || undefined}
          onClick={() => void check()}
          className="font-medium text-primary hover:underline aria-disabled:opacity-50"
        >
          {t('orgBoard.mergeNotice.check')}
        </button>
      )}
      <button type="button" data-testid="org-board-merge-notice-dismiss" onClick={onDismiss} className="font-medium text-primary hover:underline">
        {t('orgBoard.mergeNotice.dismiss')}
      </button>
    </div>
  );
}
