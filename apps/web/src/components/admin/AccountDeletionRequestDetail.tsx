import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { formatAbsolute, formatRelative } from '../account/relativeTime';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { RecordFacts, RecordPage, useRecordSource, type RecordAction } from '../shared/record';
import { readBody } from '../shared/states';
import { showToast } from '../shared/Toast';
import { AccountDeletionDecisionDialog, type DeletionDecision } from './AccountDeletionDecisionDialog';
import { useDialogAction } from './useDialogAction';

interface AdminDeletionRequest {
  requestId: string;
  status: 'pending' | 'processing' | 'completed' | 'cancelled';
  requestedAt: string;
  processBy: string;
  processedAt: string | null;
  processedBy: string | null;
  reason: string | null;
  adminNote: string | null;
  orgId: string | null;
  user: {
    id: string;
    email: string;
    name: string;
    joinedAt: string | null;
  } | null;
}

interface Props {
  requestId: string;
}

const LIST_HREF = '/admin/account-deletion-requests';

const STATUS_ROLE: Record<AdminDeletionRequest['status'], StatusPillRole> = {
  pending: 'warning',
  processing: 'info',
  completed: 'success',
  cancelled: 'neutral',
};

const urlOf = (requestId: string) => `/admin/account-deletion-requests/${encodeURIComponent(requestId)}`;

const loadRequest = async (requestId: string, signal: AbortSignal) =>
  readBody<AdminDeletionRequest>(await fetchWithAuth(urlOf(requestId), { signal }));

const statusLabel = (t: TFunction<'admin'>, status: AdminDeletionRequest['status']): string => ({
  pending: t('admin:admin.accountDeletionRequestDetail.status.pending'),
  processing: t('admin:admin.accountDeletionRequestDetail.status.processing'),
  completed: t('admin:admin.accountDeletionRequestDetail.status.completed'),
  cancelled: t('admin:admin.accountDeletionRequestDetail.status.cancelled'),
}[status]);

/** One account deletion request on the shared record layout. */
export default function AccountDeletionRequestDetail({ requestId }: Props) {
  // Keyed: a question about one request never passes to the next.
  return <DeletionRequestRecord key={requestId} requestId={requestId} />;
}

function DeletionRequestRecord({ requestId }: Props) {
  const { t } = useTranslation('admin');
  const source = useRecordSource(requestId, loadRequest);
  const { record, status, setRecord, reload } = source;
  const [deciding, setDeciding] = useState<DeletionDecision | null>(null);
  const { busy, error, run, clearError } = useDialogAction();

  // The request no longer waits for the decision the window is about: its page has the rest.
  const overtaken = !deciding || status === 'loading' ? null
    : status !== 'ready' ? (status.kind === 'notFound' ? t('admin.accountDeletionRequestDetail.toast.gone') : null)
      : record && record.status !== 'pending' ? t('admin.accountDeletionRequestDetail.toast.notWaiting', { status: statusLabel(t, record.status) })
        : record && !record.user ? t('admin.accountDeletionRequestDetail.actions.noUser')
          : null;
  useEffect(() => {
    if (!overtaken) return;
    setDeciding(null);
    showToast({ type: 'warning', message: overtaken });
  }, [overtaken]);

  const decide = async (action: DeletionDecision, adminNote: string) => {
    const result = await run(t('admin.accountDeletionRequestDetail.toast.actionFailed'), (options) => runAction<AdminDeletionRequest>({
      ...options,
      request: () => fetchWithAuth(`${urlOf(requestId)}/process`, {
        method: 'POST',
        body: JSON.stringify(adminNote ? { action, adminNote } : { action }),
      }),
      errorFallback: t('admin.accountDeletionRequestDetail.toast.actionFailed'),
      successMessage: action === 'approve'
        ? t('admin.accountDeletionRequestDetail.toast.approved')
        : t('admin.accountDeletionRequestDetail.toast.rejected'),
    }).catch(async (err: unknown) => {
      // Perhaps somebody else decided. The window stays busy until that is known.
      if (err instanceof ActionError && (err.status === 409 || err.status === 404)) await reload({ silent: true });
      throw err;
    }));
    if (!result.ok) return;
    setRecord(result.data);
    setDeciding(null);
  };

  const nameOf = (request: AdminDeletionRequest) =>
    request.user?.name || request.user?.email || t('admin.accountDeletionRequestDetail.header.title');

  const actionsOf = (): RecordAction<AdminDeletionRequest>[] => {
    const shared = {
      visibleFor: (request: AdminDeletionRequest) => request.status === 'pending',
      // The decision is confirmed with the user's email.
      appliesTo: (request: AdminDeletionRequest) =>
        request.user ? (true as const) : { reason: t('admin.accountDeletionRequestDetail.actions.noUser') },
      surfaces: ['record' as const],
      confirmation: 'own' as const,
    };
    const ask = (action: DeletionDecision) => async () => {
      clearError();
      setDeciding(action);
    };
    return [
      {
        ...shared, id: 'approve', label: t('admin.accountDeletionRequestDetail.actions.approveAndQueue'),
        confirm: 'destructive', tone: 'default', primary: true, run: ask('approve'),
      },
      {
        ...shared, id: 'reject', label: t('admin.accountDeletionRequestDetail.actions.reject'),
        confirm: 'warning', run: ask('reject'),
      },
    ];
  };

  return (
    <>
      <RecordPage<AdminDeletionRequest>
        {...source}
        // There is no link kind for a deletion request; the header reads the kind only for an organization's own record.
        kind="policy"
        id={requestId}
        object={t('admin.accountDeletionRequestDetail.object')}
        home={{ href: LIST_HREF, label: t('admin.accountDeletionRequestDetail.back') }}
        copy={{ forbidden: t('admin.accountDeletionRequestDetail.unauthorized.description') }}
        testId="deletion-request"
        breadcrumbs={(request) => [
          {
            label: t('admin.accountDeletionRequestsList.title'),
            href: LIST_HREF,
            linkLabel: t('admin.accountDeletionRequestDetail.back'),
          },
          { label: nameOf(request) },
        ]}
        header={(request) => ({
          title: nameOf(request),
          identity: [{ label: t('admin.accountDeletionRequestDetail.header.reference'), value: request.requestId, mono: true }],
          status: {
            label: statusLabel(t, request.status),
            role: STATUS_ROLE[request.status],
          },
          scope: { orgId: request.orgId },
          actions: actionsOf(),
        })}
        body={(request) => (
          <>
            {request.status === 'pending' && !request.user && (
              <p className="text-sm text-muted-foreground">{t('admin.accountDeletionRequestDetail.actions.noUser')}</p>
            )}
            {request.status !== 'pending' && <ProcessedNotice request={request} />}
            <UserCard request={request} />
            <RequestCard request={request} />
          </>
        )}
      />
      {deciding && record?.user && (
        <AccountDeletionDecisionDialog
          action={deciding}
          user={record.user}
          busy={busy}
          error={error}
          onClose={() => setDeciding(null)}
          onConfirm={(note) => void decide(deciding, note)}
        />
      )}
    </>
  );
}

/** How long ago, with the full date on hover. */
function Ago({ at }: { at: string }) {
  return <span title={formatAbsolute(at)}>{formatRelative(at)}</span>;
}

const CARD = 'space-y-4 rounded-lg border bg-card p-6 text-sm shadow-xs';

function UserCard({ request: { user } }: { request: AdminDeletionRequest }) {
  const { t } = useTranslation('admin');
  return (
    <section className={CARD}>
      <h2 className="text-base font-semibold">{t('admin.accountDeletionRequestDetail.user.title')}</h2>
      <RecordFacts
        facts={[
          { id: 'name', label: t('admin.accountDeletionRequestDetail.user.name'), value: user?.name },
          { id: 'email', label: t('admin.accountDeletionRequestDetail.user.email'), value: user?.email },
          { id: 'joined', label: t('admin.accountDeletionRequestDetail.user.joined'), value: user?.joinedAt ? formatAbsolute(user.joinedAt) : null },
          { id: 'userId', label: t('admin.accountDeletionRequestDetail.user.userId'), value: user ? <span className="font-mono text-xs">{user.id}</span> : null },
        ]}
      />
    </section>
  );
}

function RequestCard({ request }: { request: AdminDeletionRequest }) {
  const { t } = useTranslation('admin');
  return (
    <section className={CARD}>
      <h2 className="text-base font-semibold">{t('admin.accountDeletionRequestDetail.request.title')}</h2>
      <RecordFacts
        facts={[
          { id: 'requested', label: t('admin.accountDeletionRequestDetail.request.requested'), value: <Ago at={request.requestedAt} /> },
          { id: 'processBy', label: t('admin.accountDeletionRequestDetail.request.processBy'), value: <Ago at={request.processBy} /> },
          ...(request.processedAt
            ? [{ id: 'processed', label: t('admin.accountDeletionRequestDetail.request.processed'), value: <Ago at={request.processedAt} /> }]
            : []),
        ]}
      />
      <Quote label={t('admin.accountDeletionRequestDetail.request.reasonFromUser')}>
        {request.reason || <span className="italic text-muted-foreground">{t('admin.accountDeletionRequestDetail.request.noReasonGiven')}</span>}
      </Quote>
      {request.adminNote && <Quote label={t('admin.accountDeletionRequestDetail.request.adminNote')}>{request.adminNote}</Quote>}
    </section>
  );
}

/** What a person wrote. */
function Quote({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</h3>
      <div className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3 [overflow-wrap:anywhere]">{children}</div>
    </div>
  );
}

function ProcessedNotice({ request }: { request: AdminDeletionRequest }) {
  const { t } = useTranslation('admin');
  const label = request.status === 'processing'
    ? t('admin.accountDeletionRequestDetail.processedNotice.processing')
    : request.status === 'cancelled'
      ? t('admin.accountDeletionRequestDetail.processedNotice.cancelled')
      : t('admin.accountDeletionRequestDetail.processedNotice.completed');
  return (
    <section className="flex items-start gap-3 rounded-lg border bg-card p-6 shadow-xs">
      <CheckCircle2 className="mt-0.5 h-5 w-5 flex-none text-primary" aria-hidden />
      <div>
        <p className="font-medium">{label}</p>
        {request.processedAt && (
          <p className="text-sm text-muted-foreground">
            {t('admin.accountDeletionRequestDetail.processedNotice.processed', { time: formatRelative(request.processedAt) })}
          </p>
        )}
      </div>
    </section>
  );
}
