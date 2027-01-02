/**
 * Deleting scripts, the same from the row, from ticked rows and from the page
 * of a script: one question, and 20 seconds in which Undo stops it. The
 * server has no way to bring a deleted script back, so the request waits.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { BulkItemsResult, ScriptBulkCode } from '@breeze/shared';
import { formatNumber } from '../../lib/i18n/format';
import { handleActionError, runAction } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { showBulkResult, type BulkResultTicks } from '../shared/list/bulkResultToast';
import { sendAfterUndo } from './sendAfterUndo';

/** Said on `window` after a delete, for a list of scripts that is on screen: the page that asked can be gone by then. */
export const SCRIPTS_DELETED_EVENT = 'breeze:scripts-deleted';

export interface ScriptToDelete { id: string; name: string }

/** What `SCRIPT_BULK_CODES` are in the words of the scripts list. */
export const scriptBulkLabels = (t: TFunction<['scripts', 'common']>): Record<ScriptBulkCode, string> => ({
  NOT_FOUND: t('scripts:scriptList.bulk.codes.NOT_FOUND'),
  SYSTEM_SCRIPT_READ_ONLY: t('scripts:scriptList.bulk.codes.SYSTEM_SCRIPT_READ_ONLY'),
  PARTNER_WIDE_FORBIDDEN: t('scripts:scriptList.bulk.codes.PARTNER_WIDE_FORBIDDEN'),
  ACTIVE_EXECUTIONS: t('scripts:scriptList.bulk.codes.ACTIVE_EXECUTIONS'),
});

/** Nobody gets further with these by a second try. */
export const SCRIPT_FINAL_CODES: readonly ScriptBulkCode[] = ['NOT_FOUND', 'SYSTEM_SCRIPT_READ_ONLY', 'PARTNER_WIDE_FORBIDDEN'];

const toLogin = () => void navigateTo('/login', { replace: true });
/** Who to tell how it ended for a script. */
type Ending = Pick<DeleteOptions, 'onKept' | 'onDeleted'>;
/** Confirmed and still to be answered: a script that is asked for twice is deleted once, and both hear of it. */
const underway = new Map<string, Ending[]>();
function ended(id: string, how: keyof Ending): void {
  const waiting = underway.get(id) ?? [];
  underway.delete(id);
  for (const ending of waiting) ending[how]?.();
}

interface DeleteOptions {
  t: TFunction<['scripts', 'common']>;
  /** Ticked rows: one request for all, answered for each. */
  bulk?: boolean;
  /** Ticked rows: what becomes of their ticks when the answer comes. Without an answer they stay. */
  finishTicks?: BulkResultTicks<ScriptBulkCode>['finish'];
  /** Undo was in time, or the request did not succeed: the scripts are still there. */
  onKept?: () => void;
  onDeleted?: () => void;
}

/** After the question was answered with yes. */
export function deleteScriptsAfterUndo(scripts: readonly ScriptToDelete[], { t, bulk = false, finishTicks, onKept, onDeleted }: DeleteOptions): void {
  const mine: ScriptToDelete[] = [];
  for (const script of scripts) {
    const waiting = underway.get(script.id);
    if (waiting) {
      waiting.push({ onKept, onDeleted });
    } else {
      underway.set(script.id, [{ onKept, onDeleted }]);
      mine.push(script);
    }
  }
  if (mine.length === 0) return;
  const kept = () => { for (const { id } of mine) ended(id, 'onKept'); };
  const words = { name: mine[0]!.name, formatted: formatNumber(mine.length) };

  const undo = sendAfterUndo(async (leaving) => {
    let gone = new Set(mine.map(({ id }) => id));
    try {
      if (bulk) {
        const result = await runAction<BulkItemsResult<string, ScriptBulkCode>>({
          request: () => fetchWithAuth('/scripts/bulk', {
            method: 'POST', body: JSON.stringify({ action: 'delete', ids: mine.map(({ id }) => id) }), keepalive: leaving,
          }),
          errorFallback: t('scripts:scriptList.bulk.failed'),
          onUnauthorized: toLogin,
        });
        gone = new Set(result.results.filter(({ outcome }) => outcome === 'succeeded' || outcome === 'unchanged').map(({ id }) => id));
        showBulkResult(result, scriptBulkLabels(t), {
          action: 'deleted', nameOf: (id) => mine.find((script) => script.id === id)?.name, final: SCRIPT_FINAL_CODES, finish: finishTicks,
        });
      } else {
        await runAction({
          request: () => fetchWithAuth(`/scripts/${mine[0]!.id}`, { method: 'DELETE', keepalive: leaving }),
          errorFallback: t('scripts:scriptsPage.errors.delete'),
          successMessage: t('scripts:scriptsPage.toast.deleted', words),
          onUnauthorized: toLogin,
        });
      }
    } catch (err) {
      kept();
      handleActionError(err, t('scripts:scriptsPage.errors.deleteTryAgain'));
      return;
    }
    window.dispatchEvent(new Event(SCRIPTS_DELETED_EVENT));
    for (const { id } of mine) ended(id, gone.has(id) ? 'onDeleted' : 'onKept');
  });
  showToast({
    type: 'undo',
    message: t('scripts:scriptsPage.deletion.waiting', { ...words, count: mine.length }),
    clock: undo.clock,
    onUndo: () => {
      if (!undo()) {
        showToast({ type: 'warning', message: t('scripts:scriptsPage.deletion.tooLate', { ...words, count: mine.length }) });
        return;
      }
      kept();
      showToast({ type: 'success', message: t('scripts:scriptsPage.deletion.undone', { ...words, count: mine.length }), duration: 2000 });
    },
  });
}

/** As many as are named in the question; of more, their number says the rest. */
const NAMED_MAX = 5;

/** The question before any of it. `scripts` is what was asked about when it opened; null is closed. */
export function ScriptDeleteDialog({ scripts, bulk = false, onClose, onConfirm, testId }: {
  scripts: readonly ScriptToDelete[] | null;
  bulk?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  /** `<testId>-dialog` and `<testId>-confirm`. */
  testId: string;
}): ReactNode {
  const { t } = useTranslation(['scripts', 'common']);
  const asked = scripts ?? [];
  const words = { name: asked[0]?.name ?? '', formatted: formatNumber(asked.length) };
  const names = asked.slice(0, NAMED_MAX).map(({ name }) => name).filter(Boolean).join(', ');
  const more = asked.length - NAMED_MAX;
  return (
    <ConfirmDialog
      open={asked.length > 0}
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('scripts:scriptsPage.deletion.title', { ...words, count: asked.length })}
      message={(
        <div className="space-y-2">
          <p>{t('scripts:scriptsPage.deletion.question', { ...words, count: asked.length })}</p>
          {asked.length > 1 && names && (
            <p className="text-foreground">{more > 0 ? t('common:list.bulkResult.namesMore', { names, more: formatNumber(more) }) : names}</p>
          )}
          <p>{t('scripts:scriptsPage.deletion.consequence', { ...words, count: asked.length })}</p>
          {bulk && asked.length > 1 && <p>{t('scripts:scriptsPage.deletion.skipped')}</p>}
        </div>
      )}
      confirmLabel={t('common:actions.delete')}
      confirmTestId={`${testId}-confirm`}
      dialogTestId={`${testId}-dialog`}
    />
  );
}
