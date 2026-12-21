import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FLOW_BULK_MAX, type BulkItemsResult, type FlowBulkCode, type FlowSummaryDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '../../lib/navigation';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showBulkResult } from '../shared/list/bulkResultToast';
import type { ActionTargets, ObjectAction } from '../shared/list/types';

export type FlowBulkAction = 'enable' | 'disable' | 'delete_draft';

type FlowAction = ObjectAction<FlowSummaryDto, unknown>;
type Translate = (key: string) => string;

export interface UseFlowListActionsArgs {
  /** The row as the list last loaded it: its `definitionVersion` is the version sent as `expectedVersion`. */
  rowFor(id: string): FlowSummaryDto | undefined;
  refresh(): void;
}

/** The page's words for each skip code of `POST /flows/bulk`. */
function codeLabels(t: Translate): Record<FlowBulkCode, string> {
  return {
    NOT_FOUND: t('bulk.codes.NOT_FOUND'),
    PARTNER_WIDE_FORBIDDEN: t('bulk.codes.PARTNER_WIDE_FORBIDDEN'),
    VERSION_CONFLICT: t('bulk.codes.VERSION_CONFLICT'),
    ALREADY_ENABLED: t('bulk.codes.ALREADY_ENABLED'),
    NOT_ENABLED: t('bulk.codes.NOT_ENABLED'),
    FLOW_HAS_HISTORY: t('bulk.codes.FLOW_HAS_HISTORY'),
    VALIDATION_FAILED: t('bulk.codes.VALIDATION_FAILED'),
    DELEGATION_SCOPE_RESTRICTED: t('bulk.codes.DELEGATION_SCOPE_RESTRICTED'),
    SLUG_UNAVAILABLE: t('bulk.codes.SLUG_UNAVAILABLE'),
    CONVERSION_NOT_SWITCHED: t('bulk.codes.CONVERSION_NOT_SWITCHED'),
  };
}

function parseResult(data: unknown): BulkItemsResult<string, FlowBulkCode> {
  const r = data as Partial<BulkItemsResult<string, FlowBulkCode>> | null;
  if (!r || typeof r.total !== 'number' || typeof r.succeeded !== 'number') throw new Error('Malformed bulk result');
  return {
    batchId: r.batchId ?? '',
    total: r.total,
    succeeded: r.succeeded,
    unchanged: r.unchanged ?? 0,
    skipped: r.skipped ?? 0,
    failed: r.failed ?? 0,
    skippedReasons: r.skippedReasons ?? {},
    results: r.results ?? [],
  };
}

/**
 * Open, Enable, Disable and Delete draft on the shared Flows list. Enable,
 * Disable and Delete draft go through `POST /flows/bulk` (#14660), one request
 * for a row or for a selection, each flow with the version the list showed.
 * "All matching" is off: the server needs a version per flow.
 */
export function useFlowListActions({ rowFor, refresh }: UseFlowListActionsArgs): {
  actions: FlowAction[];
  /** The delete confirmation, rendered once by the page. */
  element: ReactNode;
} {
  const { t } = useTranslation('flows');
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const sendBulk = useCallback(
    async (action: FlowBulkAction, ids: string[]) => {
      const items = ids.flatMap((id) => {
        const row = rowFor(id);
        return row ? [{ id, expectedVersion: row.definitionVersion }] : [];
      });
      if (items.length === 0) return;
      try {
        const result = await runAction<BulkItemsResult<string, FlowBulkCode>>({
          request: () => fetchWithAuth('/flows/bulk', { method: 'POST', body: JSON.stringify({ action, items }) }),
          errorFallback: t('bulk.failed'),
          // Enable is refused once for the whole request when the session is not a person's.
          friendly: (code) => (code === 'interactive_session_required' ? t('enable.interactiveRequired') : undefined),
          parseSuccess: parseResult,
        });
        showBulkResult(result, codeLabels(t));
      } catch (err) {
        if (err instanceof ActionError) return; // 401: the auth redirect handles it; others: runAction toasted
        showToast({ type: 'error', message: t('bulk.failed') });
      } finally {
        refresh();
      }
    },
    [rowFor, refresh, t],
  );
  const actions = useMemo<FlowAction[]>(() => {
    const send = (action: FlowBulkAction) => async (targets: ActionTargets<unknown>) => {
      if (targets.mode === 'ids') await sendBulk(action, targets.ids);
    };
    const common = { matching: false, maxTargets: FLOW_BULK_MAX } as const;
    return [
      {
        id: 'open',
        label: t('bulk.open'),
        appliesTo: () => true,
        surfaces: ['row'],
        run: async (targets) => {
          if (targets.mode === 'ids' && targets.ids[0]) await navigateTo(`/flows/${targets.ids[0]}`);
        },
      },
      {
        id: 'enable',
        label: t('common:actions.enable'),
        permission: 'automations:write',
        appliesTo: (row) => (row.status === 'enabled' ? { reason: t('bulk.alreadyEnabled') } : true),
        surfaces: ['row', 'bulk'],
        run: send('enable'),
        ...common,
      },
      {
        id: 'disable',
        label: t('common:actions.disable'),
        permission: 'automations:write',
        appliesTo: (row) => (row.status === 'enabled' || row.status === 'paused' ? true : { reason: t('bulk.notEnabled') }),
        surfaces: ['row', 'bulk'],
        run: send('disable'),
        ...common,
      },
      {
        id: 'delete_draft',
        label: t('bulk.deleteDraft'),
        permission: 'automations:delete',
        appliesTo: (row) => (row.status === 'draft' ? true : { reason: t('bulk.notDraft') }),
        confirm: 'destructive',
        surfaces: ['bulk'],
        // Hard to undo: the page confirms first, then sends (see `element`).
        run: async (targets) => {
          if (targets.mode === 'ids') setPendingDelete(targets.ids);
        },
        ...common,
      },
    ];
  }, [t, sendBulk]);
  const element = pendingDelete && (
    <ConfirmDialog
      open
      variant="destructive"
      title={t('bulk.deleteDraft')}
      message={t('bulk.deleteDraftMessage', { count: pendingDelete.length })}
      confirmLabel={t('bulk.deleteDraft')}
      confirmTestId="flow-delete-draft-confirm"
      isLoading={deleting}
      onClose={() => setPendingDelete(null)}
      onConfirm={() => {
        const ids = pendingDelete;
        setDeleting(true);
        void sendBulk('delete_draft', ids).finally(() => {
          setDeleting(false);
          setPendingDelete(null);
        });
      }}
    />
  );
  return { actions, element };
}
