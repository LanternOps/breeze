import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FLOW_BULK_MAX,
  type BulkItemsResult,
  type FlowBulkCode,
  type FlowDetailDto,
  type FlowSummaryDto,
  type FlowValidationResult,
} from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '../../lib/navigation';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { showBulkResult, type BulkResultAction } from '../shared/list/bulkResultToast';
import type { ObjectAction } from '../shared/list/types';
import { formatNumber } from '../../lib/i18n/format';
import { getFlow } from './api';
import { FlowDisableDialog } from './FlowDisableDialog';
import { FlowEnableDialog } from './FlowEnableDialog';
import { FlowRunDialog } from './FlowRunDialog';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';

export type FlowBulkAction = 'enable' | 'disable' | 'delete_draft';

const DONE: Record<FlowBulkAction, BulkResultAction> = { enable: 'enabled', disable: 'disabled', delete_draft: 'deleted' };

type FlowAction = ObjectAction<FlowSummaryDto, unknown>;
type Translate = (key: string) => string;

export interface UseFlowListActionsArgs {
  /** The row as the list last loaded it: its `definitionVersion` is the version sent as `expectedVersion`. */
  rowFor(id: string): FlowSummaryDto | undefined;
  /** Reads the list again; it keeps its page and its filter. */
  refresh(): void;
  /** Whether the owner of the flow lets the viewer change it; without it no row offers Edit. */
  mayChange?(row: FlowSummaryDto): boolean;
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

/** What the server starts by hand: every flow with a list of triggers, and an older one that waits for a person. */
const runsByHand = ({ definition }: FlowDetailDto): boolean => definition.version === 2 || definition.trigger.type === 'manual';

/** Disable changes these only; the row action and the bulk question use the same rule. */
const canDisable = (row: FlowSummaryDto): boolean => row.status === 'enabled' || row.status === 'paused';

type NamedFlow = Pick<FlowSummaryDto, 'id' | 'name'>;

/** How many flows are read at the same time after a bulk enable, which can be of `FLOW_BULK_MAX` flows. */
const SECRET_READS = 5;

/** `triggerType` is only the first trigger, so without `triggerTypes` the row cannot rule a webhook out. */
const mayHaveWebhook = (row: FlowSummaryDto): boolean => row.triggerTypes?.includes('webhook') ?? true;

/**
 * Which of these just enabled flows have a webhook without a secret. A webhook
 * flow is not enabled without one, so the enable cleared it. The bulk answer
 * does not say so, hence the read of each record.
 */
async function readSecrets(flows: NamedFlow[]): Promise<{ cleared: NamedFlow[]; unread: NamedFlow[] }> {
  const cleared: NamedFlow[] = [];
  const unread: NamedFlow[] = [];
  for (let i = 0; i < flows.length; i += SECRET_READS) {
    const part = flows.slice(i, i + SECRET_READS);
    const read = await Promise.allSettled(part.map(({ id }) => getFlow(id)));
    read.forEach((result, n) => {
      if (result.status === 'rejected') unread.push(part[n]!);
      else if (result.value.flow.webhook && result.value.flow.webhook.secretFingerprint === null) cleared.push(part[n]!);
    });
  }
  return { cleared, unread };
}

const without = (flows: NamedFlow[], gone: NamedFlow[]): NamedFlow[] => flows.filter(({ id }) => !gone.some((g) => g.id === id));

/** The flows by name, each with a link to where its webhook secret is made. */
function WebhookLinks({ flows }: { flows: NamedFlow[] }) {
  return (
    <ul className="list-disc pl-5">
      {flows.map((flow) => (
        <li key={flow.id}>
          <a className="font-medium underline" href={`/flows/${flow.id}#webhook`} onClick={(event) => claimSamePageHashClick(event)}>{flow.name}</a>
        </li>
      ))}
    </ul>
  );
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
 * What a flow offers on the shared Flows list. Open, Edit and View runs go to
 * its pages; Run now asks in the dialog of the record. Enable,
 * Disable and Delete draft go through `POST /flows/bulk` (#14660), one request
 * for a row or for a selection, each flow with the version the list showed.
 * Disable asks first, for one flow and for several, in the words of the record.
 * Enable for one flow opens the dialog of its record instead, where approvals
 * can be given in advance. The bulk request carries none, so a bulk enable
 * first says how many of the flows would wait for a person.
 * "All matching" is off: the server needs a version per flow.
 */
export function useFlowListActions({ rowFor, refresh, mayChange }: UseFlowListActionsArgs): {
  actions: FlowAction[];
  /** The dialogs of the actions, rendered once by the page. */
  element: ReactNode;
  /** The flows whose webhook secret an enable from here cleared; rendered above the list. */
  notice: ReactNode;
  /** Takes an open question away: another list was asked for. One already answered stays until its request is. */
  dismiss(): void;
  /** The same once that other list is shown, for a question asked about a row that was still on screen until then. */
  dismissStale(): void;
} {
  const { t } = useTranslation('flows');
  const [pendingDelete, setPendingDelete] = useState<FlowSummaryDto[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [pendingDisable, setPendingDisable] = useState<{ rows: FlowSummaryDto[]; leftOut: number } | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [pendingEnable, setPendingEnable] = useState<FlowSummaryDto[] | null>(null);
  const [enabling, setEnabling] = useState(false);
  const [enableTarget, setEnableTarget] = useState<{ flow: FlowDetailDto; validation: FlowValidationResult } | null>(null);
  const [runTarget, setRunTarget] = useState<FlowDetailDto | null>(null);
  const [secretCleared, setSecretCleared] = useState<NamedFlow[]>([]);
  // Enabled together, and whether that cleared their secret could not be read.
  const [secretUnread, setSecretUnread] = useState<NamedFlow[]>([]);
  const readSeq = useRef(0);
  // The open question whose request is under way: the flow of the enable dialog, or 'bulk'. It stays until it is answered.
  const answering = useRef<string | null>(null);
  // That question outlived a change of the list, so it is no question about a row of the list before: a refusal in it is still to be read.
  const outlived = useRef(false);
  // The rows as the list showed them when the question was asked, not as it reads them later.
  const rowsOf = useCallback((ids: string[]) => ids.flatMap((id) => rowFor(id) ?? []), [rowFor]);

  /** Reads the record for the enable dialog: the list row has neither its steps nor its approvals. */
  const openEnable = useCallback(
    async (id: string) => {
      const mine = ++readSeq.current;
      try {
        const target = await getFlow(id);
        if (mine === readSeq.current) setEnableTarget(target);
      } catch (err) {
        if (mine !== readSeq.current) return;
        if (err instanceof ActionError && err.status === 401) return; // the auth redirect handles it
        showToast({ type: 'error', message: t('bulk.enableReadFailed') });
        if (err instanceof ActionError && err.status === 404) refresh();
      }
    },
    [refresh, t],
  );
  /** Reads the record for the run dialog: the row has neither its inputs nor its document. */
  const openRun = useCallback(
    async (id: string) => {
      const mine = ++readSeq.current;
      try {
        const { flow } = await getFlow(id);
        if (mine !== readSeq.current) return;
        if (flow.status !== 'enabled') {
          showToast({ type: 'warning', message: t('run.notEnabled') });
          refresh();
        } else if (!runsByHand(flow)) showToast({ type: 'warning', message: t('run.notManual') });
        else setRunTarget(flow);
      } catch (err) {
        if (mine !== readSeq.current) return;
        if (err instanceof ActionError && err.status === 401) return; // the auth redirect handles it
        showToast({ type: 'error', message: t('bulk.runReadFailed') });
        if (err instanceof ActionError && err.status === 404) refresh();
      }
    },
    [refresh, t],
  );
  const closeRun = () => {
    readSeq.current += 1;
    answering.current = null;
    outlived.current = false;
    setRunTarget(null);
  };
  const closeEnable = () => {
    readSeq.current += 1; // a read still under way must not open the dialog again
    answering.current = null;
    outlived.current = false;
    setEnableTarget(null);
  };

  /** The latest enable dialog; an answer can arrive after it was closed, or after one for another flow took its place. */
  const openTarget = useRef(enableTarget);
  openTarget.current = enableTarget;
  const isOpenFor = (id: string) => openTarget.current?.flow.id === id;

  const dismiss = useCallback(() => {
    readSeq.current += 1;
    outlived.current = answering.current !== null;
    if (outlived.current) return;
    setPendingDelete(null);
    setPendingDisable(null);
    setPendingEnable(null);
    setEnableTarget(null);
    setRunTarget(null);
  }, []);
  const dismissStale = useCallback(() => {
    if (!outlived.current) dismiss();
  }, [dismiss]);

  const checkSecrets = useCallback(async (flows: NamedFlow[]) => {
    if (flows.length === 0) return;
    const { cleared, unread } = await readSecrets(flows);
    setSecretCleared((prev) => [...without(prev, flows), ...cleared]);
    setSecretUnread((prev) => [...without(prev, flows), ...unread]);
  }, []);

  /** Answers the flows it changed, as the list showed them. */
  const sendBulk = useCallback(
    async (action: FlowBulkAction, rows: FlowSummaryDto[]): Promise<FlowSummaryDto[]> => {
      const items = rows.map((row) => ({ id: row.id, expectedVersion: row.definitionVersion }));
      if (items.length === 0) return [];
      answering.current = 'bulk';
      try {
        const result = await runAction<BulkItemsResult<string, FlowBulkCode>>({
          request: () => fetchWithAuth('/flows/bulk', { method: 'POST', body: JSON.stringify({ action, items }) }),
          errorFallback: t('bulk.failed'),
          // Enable is refused once for the whole request when the session is not a person's.
          friendly: (code) => (code === 'interactive_session_required' ? t('enable.interactiveRequired') : undefined),
          parseSuccess: parseResult,
        });
        showBulkResult(result, codeLabels(t), { action: DONE[action], nameOf: (id) => rows.find((row) => row.id === id)?.name });
        return rows.filter(({ id }) => result.results.some((item) => item.id === id && item.outcome === 'succeeded'));
      } catch (err) {
        if (err instanceof ActionError) return []; // 401: the auth redirect handles it; others: runAction toasted
        showToast({ type: 'error', message: t('bulk.failed') });
        return [];
      } finally {
        answering.current = null;
        outlived.current = false;
        refresh();
      }
    },
    [refresh, t],
  );
  const actions = useMemo<FlowAction[]>(() => {
    const goTo = (path: (id: string) => string): FlowAction['run'] => async (targets) => {
      if (targets.mode === 'ids' && targets.ids[0]) await navigateTo(path(targets.ids[0]));
    };
    const common = { matching: false, maxTargets: FLOW_BULK_MAX } as const;
    const offered: FlowAction[] = [
      {
        id: 'open',
        label: t('bulk.open'),
        appliesTo: () => true,
        surfaces: ['row'],
        run: goTo((id) => `/flows/${id}`),
      },
      {
        id: 'run_now',
        label: t('actions.runNow'),
        permission: 'automations:write',
        appliesTo: (row) => (row.status === 'enabled' ? true : { reason: t('bulk.notEnabled') }),
        surfaces: ['row'],
        run: async (targets) => {
          if (targets.mode === 'ids' && targets.ids[0]) await openRun(targets.ids[0]);
        },
      },
      {
        id: 'edit',
        label: t('detail.edit'),
        permission: 'automations:write',
        appliesTo: () => true,
        visibleFor: (row) => mayChange?.(row) ?? false,
        surfaces: ['row'],
        // On an enabled flow the editor opens read-only; it never disables one by itself.
        run: goTo((id) => `/flows/${id}/edit`),
      },
      {
        id: 'runs',
        label: t('bulk.viewRuns'),
        appliesTo: () => true,
        surfaces: ['row'],
        run: goTo((id) => `/flows/${id}#runs`),
      },
      {
        id: 'enable',
        label: t('common:actions.enable'),
        permission: 'automations:write',
        appliesTo: (row) => (row.status === 'enabled' ? { reason: t('bulk.alreadyEnabled') } : true),
        surfaces: ['row', 'bulk'],
        run: async (targets) => {
          if (targets.mode !== 'ids') return;
          if (targets.ids.length === 1) await openEnable(targets.ids[0]!);
          else setPendingEnable(rowsOf(targets.ids));
        },
        ...common,
      },
      {
        id: 'disable',
        label: t('common:actions.disable'),
        permission: 'automations:write',
        appliesTo: (row) => (canDisable(row) ? true : { reason: t('bulk.notEnabled') }),
        surfaces: ['row', 'bulk'],
        // It cancels runs in progress: the page asks first, then sends (see `element`).
        run: async (targets) => {
          if (targets.mode !== 'ids') return;
          const rows = rowsOf(targets.ids).filter(canDisable);
          if (rows.length === 0) showToast({ type: 'warning', message: t('disable.none') });
          else setPendingDisable({ rows, leftOut: targets.ids.length - rows.length });
        },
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
          if (targets.mode === 'ids') setPendingDelete(rowsOf(targets.ids));
        },
        ...common,
      },
    ];
    // A record still being read for the action before must not open its dialog over this one.
    return offered.map((action) => ({ ...action, run: (targets) => { readSeq.current += 1; return action.run(targets); } }));
  }, [t, openEnable, openRun, rowsOf, mayChange]);

  // A flow with a step of tier 3 asks a person at that step, unless it was approved in advance.
  const waiting = (pendingEnable ?? []).filter((row) => row.effectiveTier === 3).length;
  const enableTotal = pendingEnable?.length ?? 0;

  const deleteDialog = pendingDelete && (
    <ConfirmDialog
      open
      variant="destructive"
      title={t('bulk.deleteDraft')}
      message={t('bulk.deleteDraftMessage', { count: pendingDelete.length })}
      confirmLabel={t('bulk.deleteDraft')}
      confirmTestId="flow-delete-draft-confirm"
      isLoading={deleting}
      onClose={() => { if (!deleting) setPendingDelete(null); }}
      onConfirm={() => {
        const rows = pendingDelete;
        setDeleting(true);
        void sendBulk('delete_draft', rows).finally(() => {
          setDeleting(false);
          setPendingDelete(null);
        });
      }}
    />
  );
  const element = (
    <>
      {deleteDialog}
      {pendingDisable && (
        <FlowDisableDialog
          open
          count={pendingDisable.rows.length}
          name={pendingDisable.rows.length === 1 ? pendingDisable.rows[0]!.name : undefined}
          leftOut={pendingDisable.leftOut}
          isLoading={disabling}
          onClose={() => { if (!disabling) setPendingDisable(null); }}
          onConfirm={() => {
            setDisabling(true);
            void sendBulk('disable', pendingDisable.rows).finally(() => {
              setDisabling(false);
              setPendingDisable(null);
            });
          }}
        />
      )}
      {pendingEnable && (
        <ConfirmDialog
          open
          variant="warning"
          title={t('bulk.enableTitle')}
          message={
            waiting > 0
              ? t('bulk.enableWaiting', { count: waiting, waiting: formatNumber(waiting), total: formatNumber(enableTotal) })
              : t('bulk.enableNoneWaiting', { total: formatNumber(enableTotal) })
          }
          confirmLabel={t('common:actions.enable')}
          confirmTestId="flow-bulk-enable-confirm"
          dialogTestId="flow-bulk-enable-dialog"
          isLoading={enabling}
          onClose={() => { if (!enabling) setPendingEnable(null); }}
          onConfirm={() => {
            const rows = pendingEnable;
            setEnabling(true);
            void sendBulk('enable', rows)
              .finally(() => {
                setEnabling(false);
                setPendingEnable(null);
              })
              .then((enabled) => checkSecrets(enabled.filter(mayHaveWebhook).map(({ id, name }) => ({ id, name }))));
          }}
        />
      )}
      {runTarget && (
        <FlowRunDialog
          key={runTarget.id}
          open
          flow={runTarget}
          onClose={closeRun}
          onSendingChange={(sending) => { answering.current = sending ? runTarget.id : null; }}
        />
      )}
      {enableTarget && (
        <FlowEnableDialog
          key={enableTarget.flow.id}
          open
          flow={enableTarget.flow}
          validation={enableTarget.validation}
          onClose={closeEnable}
          onBusyChange={(busy) => {
            const { id } = enableTarget.flow;
            if (busy) answering.current = id;
            else if (answering.current === id) answering.current = null;
          }}
          onStale={() => {
            if (isOpenFor(enableTarget.flow.id)) void openEnable(enableTarget.flow.id);
            refresh();
          }}
          onEnabled={(result) => {
            const { id, name } = enableTarget.flow;
            if (isOpenFor(id)) closeEnable();
            setSecretCleared((prev) => {
              const others = prev.filter((flow) => flow.id !== id);
              return result.webhookSecretInvalidated === true ? [...others, { id, name }] : others;
            });
            refresh();
          }}
        />
      )}
    </>
  );

  const notice = (secretCleared.length > 0 || secretUnread.length > 0) && (
    <div className="space-y-2">
      {secretCleared.length > 0 && (
        <div
          role="status"
          className="space-y-1 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
          data-testid="flows-webhook-secret-invalidated"
        >
          <p>{t('bulk.webhookSecretCleared')}</p>
          <WebhookLinks flows={secretCleared} />
        </div>
      )}
      {secretUnread.length > 0 && (
        <ReadFailed
          variant="warning"
          message={<>{t('bulk.webhookSecretUnread')}<WebhookLinks flows={secretUnread} /></>}
          onRetry={() => checkSecrets(secretUnread)}
          testId="flows-webhook-secret-unread"
        />
      )}
    </div>
  );
  return { actions, element, notice, dismiss, dismissStale };
}
