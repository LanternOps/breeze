import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { SCRIPT_BULK_MAX, type BulkItemsResult, type ScriptBulkCode } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { scriptExecutionsHref } from '../../lib/deviceScriptsLink';
import { formatNumber } from '../../lib/i18n/format';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { showToast } from '../shared/Toast';
import { finishIds, showBulkResult } from '../shared/list/bulkResultToast';
import { opensPage } from '../shared/list/opensPage';
import type { ActionTargets, ObjectAction, RowTicks } from '../shared/list/types';
import { useListSetChange } from '../shared/list/useListSetChange';
import { deleteScriptsAfterUndo, SCRIPT_FINAL_CODES, scriptBulkLabels, ScriptDeleteDialog } from './deleteScripts';
import { SCRIPT_LEGACY_KEYS } from './scriptFilterQuery';
import type { Script } from './ScriptList';
import { scriptLockText, useScriptOwnerLock } from './useScriptLock';

type CategoryBody = { action: 'set_category'; ids: string[]; category: string };

export interface ScriptListActionOptions {
  /** The rows of the list: a row action receives the row's id and finds the script here. */
  scripts: Script[];
  /** The categories the category dialog suggests. */
  categories: string[];
  onRun?: (script: Script) => void;
  onDuplicate?: (script: Script) => void;
  /** The row delete: the page owns its undo window. */
  onDelete?: (script: Script) => void;
  /** A bulk request changed something: the page reloads the scripts. */
  onChanged: () => void;
  /** A bulk question opened or closed: the page opens nothing over one. Must keep its identity between renders. */
  onQuestion?: (open: boolean) => void;
}

type Targets = ActionTargets<unknown>;

/** Ticked rows only: the scripts list is a static source, so it has no "all matching". */
function tickedIds(targets: Targets): string[] {
  if (targets.mode !== 'ids') throw new Error('Script bulk actions take ticked rows only');
  return targets.ids;
}

/**
 * The scripts list's row and bulk actions (#7947). Bulk Delete and Change
 * category go through `POST /scripts/bulk`; each asks in its own dialog first,
 * so the action's `run` only records what was asked and the dialog sends it.
 * The page hears of a delete through `SCRIPTS_DELETED_EVENT`, of the rest through `onChanged`.
 */
export function useScriptListActions(opts: ScriptListActionOptions): {
  actions: ObjectAction<Script, unknown>[];
  element: ReactNode;
} {
  const { t } = useTranslation(['scripts', 'common']);
  const { scripts, categories, onRun, onDuplicate, onDelete, onChanged, onQuestion } = opts;
  const [pending, setPending] = useState<{ kind: 'delete' | 'category'; ids: string[]; ticks?: RowTicks<unknown> } | null>(null);
  const [category, setCategory] = useState('');
  const [busy, setBusy] = useState(false);

  const ownerLock = useScriptOwnerLock();
  // A script of somebody else has no Edit and no Delete in its menu.
  // The list takes no tick for it; one ticked before that was known is left out, and alone the bar says why.
  const ofOwner = useMemo<Pick<ObjectAction<Script, unknown>, 'visibleFor' | 'appliesTo' | 'explainIneligible'>>(() => ({
    visibleFor: (script) => ownerLock(script) === null,
    appliesTo: (script) => {
      const lock = ownerLock(script);
      return lock ? { reason: scriptLockText(t, lock) } : true;
    },
    explainIneligible: true,
  }), [ownerLock, t]);

  const byId = useMemo(() => new Map(scripts.map((s) => [s.id, s])), [scripts]);

  const close = () => setPending(null);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: pending?.kind === 'category' && category.trim() !== '', busy, onClose: close });
  const asking = pending !== null;
  useEffect(() => {
    if (!asking) return;
    onQuestion?.(true);
    return () => onQuestion?.(false);
  }, [asking, onQuestion]);
  // The question is about rows ticked in the list as it was.
  useListSetChange(close, { legacyKeys: SCRIPT_LEGACY_KEYS });

  const send = async (body: CategoryBody) => {
    const asked = pending;
    setBusy(true);
    try {
      const result = await runAction<BulkItemsResult<string, ScriptBulkCode>>({
        request: () => fetchWithAuth('/scripts/bulk', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('scripts:scriptList.bulk.failed'),
      });
      // Only the question that was answered: a change of the list closed it, and another can be open.
      setPending((open) => (open === asked ? null : open));
      showBulkResult(result, scriptBulkLabels(t), {
        action: 'moved',
        nameOf: (id) => byId.get(id)?.name,
        final: SCRIPT_FINAL_CODES,
        finish: finishIds(asked?.ticks),
      });
      onChanged();
    } catch (err) {
      // An ActionError was toasted by runAction; the dialog stays open to retry.
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('scripts:scriptList.bulk.failed') });
      }
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = () => {
    if (pending?.kind !== 'delete') return;
    deleteScriptsAfterUndo(pending.ids.map((id) => ({ id, name: byId.get(id)?.name ?? '' })), {
      t, bulk: true, finishTicks: finishIds(pending.ticks),
    });
    close();
  };

  const ask = (kind: 'delete' | 'category', targets: Targets, ticks?: RowTicks<unknown>) => {
    setCategory('');
    // The bar counted only these, and hands over every ticked row.
    const ids = tickedIds(targets).filter((id) => {
      const script = byId.get(id);
      return !script || !ownerLock(script);
    });
    setPending({ kind, ids, ticks });
  };

  const actions = useMemo<ObjectAction<Script, unknown>[]>(() => {
    const rowAction = (
      id: string,
      label: string,
      handler: ((script: Script) => void) | undefined,
      extra: Partial<ObjectAction<Script, unknown>> = {},
    ): ObjectAction<Script, unknown> => ({
      id,
      label,
      appliesTo: () => true,
      surfaces: ['row'],
      run: async (targets) => {
        const script = targets.mode === 'ids' && targets.ids[0] !== undefined ? byId.get(targets.ids[0]) : undefined;
        if (script) handler?.(script);
      },
      ...extra,
    });
    const list: ObjectAction<Script, unknown>[] = [
      ...(onRun ? [rowAction('run', t('common:actions.run'), onRun, { primary: true, permission: 'scripts:execute' })] : []),
      rowAction('runs', t('scripts:scriptExecutionsPage.title'), undefined, { permission: 'scripts:read', ...opensPage((script) => scriptExecutionsHref(script.id)) }),
      rowAction('edit', t('common:actions.edit'), undefined, { permission: 'scripts:write', ...ofOwner, ...opensPage((script) => `/scripts/${script.id}`) }),
    ];
    if (onDuplicate) list.push(rowAction('duplicate', t('scripts:scriptList.actions.duplicateTitle'), onDuplicate, { permission: 'scripts:write' }));
    list.push(rowAction('delete', t('common:actions.delete'), onDelete, { permission: 'scripts:delete', confirm: 'destructive', ...ofOwner }));
    list.push({
      id: 'changeCategory',
      label: t('scripts:scriptList.bulk.changeCategory'),
      permission: 'scripts:write',
      ...ofOwner,
      maxTargets: SCRIPT_BULK_MAX,
      matching: false,
      surfaces: ['bulk'],
      run: async (targets, _rows, ticks) => ask('category', targets, ticks),
    });
    list.push({
      id: 'bulkDelete',
      label: t('common:actions.delete'),
      permission: 'scripts:delete',
      ...ofOwner,
      maxTargets: SCRIPT_BULK_MAX,
      matching: false,
      confirm: 'destructive',
      surfaces: ['bulk'],
      run: async (targets, _rows, ticks) => ask('delete', targets, ticks),
    });
    return list;
  }, [t, byId, ofOwner, ownerLock, onRun, onDuplicate, onDelete]);

  const count = formatNumber(pending?.ids.length ?? 0);
  const element = (
    <>
      <ScriptDeleteDialog
        scripts={pending?.kind === 'delete' ? pending.ids.map((id) => ({ id, name: byId.get(id)?.name ?? '' })) : null}
        bulk
        onClose={close}
        onConfirm={confirmDelete}
        testId="script-bulk-delete"
      />
      <Dialog
        open={pending?.kind === 'category'}
        onClose={requestClose}
        title={t('scripts:scriptList.bulk.categoryTitle')}
        maxWidth="md"
        className="p-6"
      >
        <div data-testid="script-bulk-category-dialog">
          <h2 className="text-lg font-semibold">{t('scripts:scriptList.bulk.categoryTitle')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('scripts:scriptList.bulk.categoryMessage', { formatted: count })}
          </p>
          <label htmlFor="script-bulk-category-input" className="mt-4 block text-sm font-medium">
            {t('scripts:scriptList.headers.category')}
          </label>
          <input
            id="script-bulk-category-input"
            data-testid="script-bulk-category-input"
            list="script-bulk-category-options"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            placeholder={t('scripts:scriptList.bulk.categoryPlaceholder')}
            maxLength={100}
            className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          <datalist id="script-bulk-category-options">
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              onClick={requestClose}
              disabled={busy}
              data-testid="script-bulk-category-cancel"
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:opacity-50"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              disabled={busy || category.trim() === ''}
              onClick={() => pending && void send({ action: 'set_category', ids: pending.ids, category: category.trim() })}
              data-testid="script-bulk-category-confirm"
              className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('common:actions.apply')}
            </button>
          </div>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );

  return { actions, element };
}
