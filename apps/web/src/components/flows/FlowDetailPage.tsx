import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { LayoutDashboard, ListChecks, Webhook } from 'lucide-react';
import { useFeaturesStore, useFlowsGate } from '../../stores/featuresStore';
import { useAiStore } from '../../stores/aiStore';
import { useAuthStore } from '../../stores/auth';
import { ActionError } from '@/lib/runAction';
import { useJwtClaims } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { RecordPage, RecordState, useRecordSource, type RecordTab } from '../shared/record';
import { StateRegion } from '../shared/states';
import { deleteFlowDraft, disableFlow, getFlow } from './api';
import { FlowDisableDialog } from './FlowDisableDialog';
import { FlowEnableDialog } from './FlowEnableDialog';
import { useFlowListActions } from './flowListActions';
import { FlowOverviewTab } from './FlowOverviewTab';
import { FLOWS_HREF, flowBreadcrumbs, flowHeader, hasWebhook, type DeleteHistory, type FlowRecord } from './flowRecordHeader';
import { FlowRunDialog } from './FlowRunDialog';
import { FlowRunsTab } from './FlowRunsTab';
import { FLOW_RUNS_HASH_KEYS } from './flowRunsHash';
import { FlowWebhookPanel } from './FlowWebhookPanel';

async function loadFlow(flowId: string): Promise<FlowRecord> {
  const { flow, validation } = await getFlow(flowId);
  return { ...flow, validation };
}

/** `#step-<id>` selects a step in the Overview's list (`FlowStepList`). */
const tabOfHash = (hash: string): string | undefined => (hash.startsWith('step-') ? 'overview' : undefined);

/**
 * Flow detail (#5218 W3 PR B review surface; #5219 W4 adds enable / disable /
 * run-now; Flows completion W01e #12438 adds Edit and Delete draft) on the
 * shared record layout (#14900). A flow is built in the manual editor
 * (`/flows/new`, `/flows/<id>/edit`), drafted in AI chat, or moved from a Job;
 * this page reviews and operates it.
 *
 * While the server has flows switched off, nothing is requested. While it could
 * not be asked, that is a failed load and not a missing flow.
 */
export default function FlowDetailPage({ flowId }: { flowId: string }) {
  const { t } = useTranslation('flows');
  const { enabled, loaded } = useFlowsGate();
  const configOk = useFeaturesStore((s) => s.configOk);
  const reloading = useFeaturesStore((s) => s.reloading);
  // Keyed: a dialog or a notice of one flow never passes to the next.
  if (enabled) return <FlowRecordPage key={flowId} flowId={flowId} />;
  return (
    <StateRegion label={t('flowRecord.object')}>
      <RecordState
        id={flowId}
        object={t('flowRecord.object')}
        home={{ href: FLOWS_HREF, label: t('detail.back') }}
        status={loaded && !reloading ? { kind: configOk ? 'notFound' : 'error' } : 'loading'}
        onRetry={() => void useFeaturesStore.getState().reload()}
        testId="flow"
      />
    </StateRegion>
  );
}

/**
 * Gates (UX only: the API re-checks every one):
 * - Enable / Disable / Run now / Edit need `automations.write`. Edit shows for
 *   every status: on an enabled flow it opens the editor read-only, where
 *   "Disable and edit" is the explicit confirmation (spec §3.1). Edit itself
 *   never disables.
 * - Delete draft needs `automations.delete` and a draft that was never
 *   published and never moved from a Job. A 409 `flow_has_history` (the row
 *   gained history since load) is explained inline, with a link to the Job's
 *   conversion panel built from the 409 body.
 * - On a partner-wide flow, Edit and Delete are hidden from an org-scoped
 *   viewer and from a partner user who cannot manage partner-wide state.
 */
function FlowRecordPage({ flowId }: { flowId: string }) {
  const { t } = useTranslation('flows');
  const [enableOpen, setEnableOpen] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [disabling, setDisabling] = useState(false);
  // W05 (#10270): the enable that just ran cleared the webhook secret.
  const [secretInvalidated, setSecretInvalidated] = useState(false);
  // The version on screen when the delete question opened; null while it is closed.
  // A read that lands behind the question must not change what is deleted.
  const [deleteVersion, setDeleteVersion] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteHistory, setDeleteHistory] = useState<DeleteHistory | null>(null);
  const pageOpen = useRef(true);
  useEffect(() => {
    pageOpen.current = true;
    return () => { pageOpen.current = false; };
  }, []);
  const jwt = useJwtClaims();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const viewerId = useAuthStore((s) => s.user?.id);

  // Read here, not by the shell: the dialogs below need the flow too.
  const source = useRecordSource(flowId, loadFlow);
  const { record: flow, reload: read } = source;
  const reload = useCallback(() => void read({ silent: true }), [read]);
  // For what each action is and needs. The dialogs are this page's own, so the hook's are not drawn.
  const { actions: registry } = useFlowListActions({ rowFor: () => flow ?? undefined, refresh: reload });

  // A partner-wide flow is edited or deleted only by a partner/system viewer
  // who may manage partner-wide state (`canManagePartnerWide` absent = capable).
  const viewerScope = jwt.status === 'resolved' ? jwt.claims.scope : null;
  const ownerAllowsChange = ({ ownerScope }: FlowRecord): boolean =>
    ownerScope !== 'partner' || ((viewerScope === 'partner' || viewerScope === 'system') && canManagePartnerWide !== false);

  // A chat opens through the store: it has no address of its own.
  const openChat = async (sessionId: string) => {
    await useAiStore.getState().switchSession(sessionId);
    if (useAiStore.getState().sessionId === sessionId) useAiStore.getState().open();
    else showToast({ type: 'error', message: t('detail.chatUnavailable') });
  };

  const confirmDelete = async () => {
    if (deleting || deleteVersion === null) return;
    setDeleting(true);
    try {
      await deleteFlowDraft(flowId, deleteVersion);
      setDeleteVersion(null);
      if (pageOpen.current) void navigateTo(FLOWS_HREF);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      setDeleteVersion(null);
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('errors.deleteFailed') });
        return;
      }
      const body = err.body && typeof err.body === 'object' ? (err.body as { error?: unknown; automationId?: unknown }) : {};
      if (body.error === 'flow_has_history') {
        setDeleteHistory({ automationId: typeof body.automationId === 'string' && body.automationId ? body.automationId : null });
      } else if (body.error === 'version_conflict') {
        reload();
      }
      // Any other ActionError was already toasted by runAction.
    } finally {
      setDeleting(false);
    }
  };

  const confirmDisable = async () => {
    if (disabling) return;
    setDisabling(true);
    try {
      await disableFlow(flowId);
      setDisableOpen(false);
      reload();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('errors.disableFailed') }); // ActionError already toasted
      setDisableOpen(false);
      reload(); // the flow's state may have changed under us (e.g. already disabled)
    } finally {
      setDisabling(false);
    }
  };

  const tabs = (record: FlowRecord): RecordTab<FlowRecord>[] => [
    {
      id: 'overview',
      label: t('tabs.overview'),
      icon: <LayoutDashboard className="h-4 w-4" />,
      render: (f) => <FlowOverviewTab flow={f} />,
    },
    {
      id: 'runs',
      label: t('tabs.runs'),
      icon: <ListChecks className="h-4 w-4" />,
      hashKeys: FLOW_RUNS_HASH_KEYS,
      render: (f) => <FlowRunsTab flowId={f.id} ownerScope={f.ownerScope} />,
    },
    ...(hasWebhook(record)
      ? [{
          id: 'webhook',
          label: t('tabs.webhook'),
          icon: <Webhook className="h-4 w-4" />,
          render: (f, ctx) => (
            <FlowWebhookPanel
              flow={f}
              canWrite={ctx.can('automations', 'write')}
              onSecretChanged={() => { setSecretInvalidated(false); reload(); }}
            />
          ),
        } satisfies RecordTab<FlowRecord>]
      : []),
  ];

  return (
    <div data-testid={flow ? 'flow-detail' : undefined}>
      <RecordPage<FlowRecord>
        {...source}
        kind="flow"
        id={flowId}
        object={t('flowRecord.object')}
        home={{ href: FLOWS_HREF, label: t('detail.back') }}
        className="mx-auto max-w-6xl"
        testId="flow"
        breadcrumbs={(f) => flowBreadcrumbs(t, f)}
        header={(f, ctx) =>
          flowHeader(t, f, {
            registry,
            canWrite: ctx.can('automations', 'write'),
            ownerAllowsChange: ownerAllowsChange(f),
            onEnable: () => setEnableOpen(true),
            onRunNow: () => setRunOpen(true),
            onDisable: () => setDisableOpen(true),
            onDelete: () => setDeleteVersion(f.definitionVersion),
            secretInvalidated,
            onOpenWebhook: () => ctx.openTab('webhook'),
            // Only the person who had the chat can read it.
            onOpenChat:
              f.aiSessionId && viewerId !== undefined && f.createdByUserId === viewerId && ctx.can('ai_sessions', 'use')
                ? () => void openChat(f.aiSessionId!)
                : null,
            deleteHistory,
          })
        }
        tabs={tabs}
        tabStripTestId="flow-tabs"
        resolveTab={tabOfHash}
      />

      {flow && enableOpen && (
        <FlowEnableDialog
          open
          flow={flow}
          validation={flow.validation}
          onClose={() => setEnableOpen(false)}
          onStale={reload}
          onEnabled={(result) => {
            setEnableOpen(false);
            setSecretInvalidated(result.webhookSecretInvalidated === true);
            reload();
          }}
        />
      )}
      {flow && runOpen && <FlowRunDialog open flow={flow} onClose={() => setRunOpen(false)} />}
      {flow && (
        <>
          <FlowDisableDialog
            open={disableOpen}
            isLoading={disabling}
            onClose={() => setDisableOpen(false)}
            onConfirm={() => void confirmDisable()}
          />
          <ConfirmDialog
            open={deleteVersion !== null}
            onClose={() => setDeleteVersion(null)}
            onConfirm={() => void confirmDelete()}
            title={t('detail.deleteConfirmTitle')}
            message={t('detail.deleteConfirmMessage')}
            confirmLabel={t('detail.delete')}
            variant="destructive"
            isLoading={deleting}
            confirmTestId="flow-delete-confirm"
          />
        </>
      )}
    </div>
  );
}
