import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { usePermissions } from '../../lib/permissions';
import AccessDenied from '../shared/AccessDenied';
import { Plus, Send, Webhook as WebhookIcon } from 'lucide-react';
import WebhookList, { type Webhook, type WebhookOwnerFilter, isWebhookActive, NONE_BUSY, whileBusy } from './WebhookList';
import WebhookForm, { type WebhookFormValues, webhookEventOptions } from './WebhookForm';
import WebhookDeliveryHistory, { normalizeDelivery, type WebhookDelivery } from './WebhookDeliveryHistory';
import { fetchWithAuth, handleSessionExpired, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { formSecretValue, isMaskedSecret, MASKED_SECRET } from '@/lib/redactedSecret';
import { Trans, useTranslation } from 'react-i18next';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { ErrorState, StateRegion } from '../shared/states';
import { lastPage, ListPager } from '../shared/list/ListPager';
import { useListFocus } from '../shared/list/useListFocus';
import { parsePagedAnswer, shownPage, usePagedRead, type PagedAnswer } from '../shared/list/usePagedRead';
import { fetchAllPages } from '@/lib/fetchAllPages';
import { findMade, holds, madeBy } from '@/lib/findMade';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { isLostAnswer, useLostAnswer } from '@/lib/useLostAnswer';
import { webhookEventLabel } from './webhookEventLabel';
import { IntegrationPanelHeader } from '../integrations/IntegrationPanelHeader';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

type ModalMode = 'closed' | 'create' | 'edit' | 'delete';

const FORM_TITLE_ID = 'webhook-form-dialog-title';
const DELETE_TITLE_ID = 'webhook-delete-dialog-title';

export interface WebhooksPageProps {
  /** Rendered as a panel inside the Integrations page, which owns the page h1:
   *  the title drops to an h2 panel header. Standalone routes keep the h1. */
  embedded?: boolean;
}

/** The page size the API uses by itself. */
const DELIVERIES_PER_PAGE = 50;

const defaultEventType = webhookEventOptions[0]?.value ?? 'device.online';

// #9652: the API stores bearer auth as an encrypted `Authorization: Bearer
// <token>` custom header. The form shows it as the Bearer option instead of
// a custom header row, and writes it back as that header.
const isAuthorizationHeader = (key: string) => key.trim().toLowerCase() === 'authorization';
const webhookFormAuthType = (webhook: Webhook): 'hmac' | 'bearer' =>
  webhook.authType === 'bearer' ? 'bearer' : 'hmac';

const isSameOwner = (row: Webhook, values: WebhookFormValues) =>
  (row.ownerScope === 'partner') === (values.ownerScope === 'partner');

/** The address as the list answers it: without login, query, fragment and final slash (`redactUrlForLogs` of the API). */
const listedUrl = (raw: string): string => {
  try {
    const url = new URL(raw);
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch { return raw; }
};

// Reading webhooks requires webhooks:read (GET /webhooks and the delivery
// history). Without it the page shows the permission-denied state and makes no
// request. UX only — every route re-checks server-side.
export default function WebhooksPage({ embedded = false }: WebhooksPageProps = {}) {
  usePageHistory();
  const { permissions, can } = usePermissions();
  if (!can('webhooks', 'read')) {
    // Grants still loading: render nothing rather than flash the denied state.
    if (!permissions) return null;
    return <AccessDenied testId="webhooks-access-denied" />;
  }
  return <WebhooksPageContent embedded={embedded} />;
}

function WebhooksPageContent({ embedded }: { embedded: boolean }) {
  const { t } = useTranslation('common');
  const { can } = usePermissions();
  // UX gate: every webhook write (create, edit, delete, pause/resume, test,
  // retry) requires organizations:write. A webhooks:read-only caller sees the
  // list, details and delivery history with no write controls.
  const canManage = can('organizations', 'write');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { currentOrgId } = useOrgStore();
  const [ownerScope, setOwnerScope] = useState<WebhookOwnerFilter>('all');

  useEffect(() => {
    const readOwnerScope = () => {
      const value = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('ownerScope');
      setOwnerScope(value === 'partner' || value === 'organization' ? value : 'all');
    };
    readOwnerScope();
    window.addEventListener('hashchange', readOwnerScope);
    return () => window.removeEventListener('hashchange', readOwnerScope);
  }, []);

  const changeOwnerScope = (value: WebhookOwnerFilter) => {
    window.location.hash = value === 'all' ? 'webhooks' : `webhooks?ownerScope=${value}`;
    setOwnerScope(value);
  };
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [modalMode, setModalMode] = useState<ModalMode>('closed');
  const [selectedWebhook, setSelectedWebhook] = useState<Webhook | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** Why the open form was not saved; `error` is about the list. */
  const [formError, setFormError] = useState<string>();
  const [activeWebhookId, setActiveWebhookId] = useState<string | null>(null);
  const [testEvent, setTestEvent] = useState<string>(defaultEventType);
  const [testing, setTesting] = useState(NONE_BUSY);

  // The newest request wins. A quiet one, after an action, keeps the list on
  // screen with its search and status filter.
  const listRequestRef = useRef(0);
  const listReadingRef = useRef(false);
  // Read when a request starts: the filter may change while an action runs.
  const ownerScopeRef = useRef(ownerScope);
  ownerScopeRef.current = ownerScope;
  const activeWebhookIdRef = useRef<string | null>(null);
  activeWebhookIdRef.current = activeWebhookId;

  const fetchWebhooks = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    const request = ++listRequestRef.current;
    listReadingRef.current = true;
    try {
      if (!quiet) setLoading(true);
      setError(undefined);
      const owner = ownerScopeRef.current;
      const ownerQuery = owner === 'all' ? '' : `&ownerScope=${owner}`;
      // Every page: the count, the search and the filters below cover all webhooks.
      const rows = await fetchAllPages<Webhook>(async (page, limit) => {
        const response = await fetchWithAuth(`/webhooks?page=${page}&limit=${limit}${ownerQuery}`);
        if (!response.ok) {
          throw new Error(stableT('longTail.webhooks.WebhooksPage.errors.fetchWebhooks'));
        }
        return response.json();
      });
      if (request !== listRequestRef.current) return;
      // A webhook added while the pages are read moves another one to the next page as well.
      setWebhooks([...new Map((rows ?? []).map(row => [row.id, row])).values()]);
    } catch (err) {
      if (request !== listRequestRef.current) return;
      setError(err instanceof Error ? err.message : stableT('longTail.webhooks.WebhooksPage.errors.generic'));
    } finally {
      if (request === listRequestRef.current) {
        listReadingRef.current = false;
        setLoading(false);
      }
    }
  }, [stableT]);

  useEffect(() => {
    fetchWebhooks();
  }, [fetchWebhooks, ownerScope]);

  useEffect(() => {
    if (!webhooks.length) {
      setActiveWebhookId(null);
      return;
    }

    if (!activeWebhookId) {
      setActiveWebhookId(webhooks[0]?.id ?? null);
      return;
    }

    const stillExists = webhooks.some(webhook => webhook.id === activeWebhookId);
    if (!stillExists) {
      setActiveWebhookId(webhooks[0]?.id ?? null);
    }
  }, [webhooks, activeWebhookId]);

  // A page number belongs to the webhook it was chosen for; another one starts at its newest delivery.
  const [chosenPage, setChosenPage] = useState<{ webhookId: string | null; page: number }>({ webhookId: null, page: 1 });
  const deliveriesPage = chosenPage.webhookId === activeWebhookId ? chosenPage.page : 1;
  const history = usePagedRead<PagedAnswer<Record<string, unknown>>>(
    activeWebhookId && `/webhooks/${activeWebhookId}/deliveries?page=${deliveriesPage}&limit=${DELIVERIES_PER_PAGE}`,
    { scope: activeWebhookId ?? '', parse: parsePagedAnswer },
  );
  const deliveries = useMemo(() => history.answer?.data.map(normalizeDelivery) ?? [], [history.answer]);
  const reloadDeliveries = history.reload;
  const deliveriesTotal = history.answer?.pagination.total ?? 0;
  // The page lost its rows since it was counted: that is no empty history. It
  // counts as loading, also while the earlier page is read.
  const deliveriesGone = history.answer !== null && deliveries.length === 0 && deliveriesTotal > 0
    && (deliveriesPage > 1 || history.loading);
  useEffect(() => {
    if (!deliveriesGone || history.loading) return;
    setChosenPage({
      webhookId: activeWebhookId,
      page: Math.min(deliveriesPage - 1, lastPage(deliveriesTotal, DELIVERIES_PER_PAGE)),
    });
  }, [deliveriesGone, history.loading, activeWebhookId, deliveriesPage, deliveriesTotal]);

  // The server keeps the failed delivery and adds a new one, so the old row
  // could be sent again. Retry stays off while one is sent (no `readBefore`),
  // and then until an answer other than `readBefore` is there.
  const [retryLocks, setRetryLocks] = useState<Record<string, { readBefore?: unknown }>>({});
  const historyAnswerRef = useRef<unknown>(null);
  historyAnswerRef.current = history.answer;
  const retryLock = activeWebhookId ? retryLocks[activeWebhookId] : undefined;
  const retryLocked = retryLock !== undefined
    && (!('readBefore' in retryLock) || retryLock.readBefore === history.answer);

  const activeWebhook = useMemo(
    () => webhooks.find(webhook => webhook.id === activeWebhookId) ?? null,
    [webhooks, activeWebhookId]
  );

  useEffect(() => {
    if (!activeWebhook) return;
    const defaultEvent = activeWebhook.events?.[0] ?? defaultEventType;
    setTestEvent(prev => (activeWebhook.events?.includes(prev) ? prev : defaultEvent));
  }, [activeWebhook]);

  // Counts what the user opened: a save or a deletion that finishes later must
  // not close a form that was opened since, or write into it.
  const openSeq = useRef(0);
  /** A new webhook whose save got no answer: a second one would send every event twice. */
  const lostHook = useLostAnswer();
  /** Such a one, found when the form was changed since: the next Save changes it. */
  const madeHook = useRef<Webhook | null>(null);
  const nextOpenSeq = () => {
    openSeq.current += 1;
    madeHook.current = null;
    lostHook.clear();
    setSubmitting(false);
    setFormError(undefined);
    return openSeq.current;
  };

  // Edits still being saved, by webhook, with what the server stored.
  const savesRef = useRef(new Map<string, Promise<Partial<Webhook> | undefined>>());

  const handleCreate = () => {
    nextOpenSeq();
    setSelectedWebhook(null);
    setModalMode('create');
  };

  const handleEdit = async (webhook: Webhook) => {
    const seq = nextOpenSeq();
    // A form over the values from before a save would write them back.
    const saving = savesRef.current.get(webhook.id);
    const saved = saving && await saving;
    if (seq !== openSeq.current) return;
    setSelectedWebhook({ ...webhook, ...saved });
    setModalMode('edit');
  };

  const handleDelete = (webhook: Webhook) => {
    nextOpenSeq();
    setSelectedWebhook(webhook);
    setModalMode('delete');
  };

  const handleTest = async (webhook: Webhook, eventType?: string) => {
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/webhooks/${webhook.id}/test`, {
            method: 'POST',
            body: JSON.stringify({
              event: eventType ?? webhook.events?.[0] ?? defaultEventType
            })
          }),
        errorFallback: t('longTail.webhooks.WebhooksPage.errors.testFailed'),
        successMessage: t('longTail.webhooks.WebhooksPage.success.testQueued'),
        onUnauthorized: handleSessionExpired,
      });

      await fetchWebhooks({ quiet: true });
      if (activeWebhookIdRef.current === webhook.id) {
        // The test is the newest delivery.
        setChosenPage({ webhookId: webhook.id, page: 1 });
        reloadDeliveries();
      }
    } catch (err) {
      handleActionError(err, t('longTail.webhooks.WebhooksPage.errors.testFailed'));
    }
  };

  const handleToggle = async (webhook: Webhook, enabled: boolean) => {
    const errorFallback = enabled
      ? t('longTail.webhooks.WebhooksPage.errors.enableWebhook')
      : t('longTail.webhooks.WebhooksPage.errors.disableWebhook');
    try {
      // PATCH speaks `status`; an `enabled` key is stripped by the API's
      // schema, which made this toggle a silent no-op (#6767).
      const updated = await runAction<Partial<Webhook>>({
        request: () => fetchWithAuth(`/webhooks/${webhook.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: enabled ? 'active' : 'paused' })
        }),
        errorFallback,
        successMessage: enabled
          ? t('longTail.webhooks.WebhooksPage.success.enabled')
          : t('longTail.webhooks.WebhooksPage.success.disabled'),
        onUnauthorized: handleSessionExpired,
      });

      // Render what the server saved, not what we asked for.
      setWebhooks(prev =>
        prev.map(item =>
          item.id === webhook.id
            ? { ...item, status: updated?.status ?? (enabled ? 'active' : 'paused') }
            : item
        )
      );
      // A read that is still under way may hold the former status.
      if (listReadingRef.current) void fetchWebhooks({ quiet: true });
    } catch (err) {
      handleActionError(err, errorFallback);
    }
  };

  const handleCloseModal = () => {
    nextOpenSeq();
    setModalMode('closed');
    setSelectedWebhook(null);
  };

  const transformFormToPayload = (values: WebhookFormValues, current: Webhook | null) => {
    const enabled = values.enabled ?? true;
    // The API has no `enabled` field. On edit, only send `status` when the
    // switch actually changed, so saving an untouched `failed` webhook does not
    // quietly re-activate it (#6767).
    const status = current && enabled === isWebhookActive(current)
      ? undefined
      : enabled ? 'active' : 'paused';
    const headers = values.headers?.filter(header => header.key) ?? [];
    let secret: { secret?: string | null } = { secret: values.secret };
    if (values.authType === 'bearer') {
      // A masked token means "keep the stored one": the API resolves a masked
      // value by exact key, then by position, so send the stored header's own
      // key spelling back or it may resolve to a different header.
      const storedKey = current && webhookFormAuthType(current) === 'bearer'
        ? current.headers?.find(header => isAuthorizationHeader(header.key))?.key
        : undefined;
      const token = (values.bearerToken ?? '').trim().replace(/^bearer\s+/i, '');
      headers.push({
        key: storedKey ?? 'Authorization',
        value: isMaskedSecret(token) ? MASKED_SECRET : `Bearer ${token}`,
      });
      // Switching an HMAC webhook to bearer clears its signing secret.
      secret = current && webhookFormAuthType(current) !== 'bearer' ? { secret: null } : {};
    }

    return {
      name: values.name,
      url: values.url,
      events: values.events,
      payloadVersion: values.payloadVersion,
      ...(status ? { status } : {}),
      ...secret,
      headers
    };
  };

  const transformWebhookToForm = (webhook: Webhook): Partial<WebhookFormValues> => {
    const authType = webhookFormAuthType(webhook);
    // The API never returns the stored secret, only `hasSecret`, and returns
    // each header value as a redaction marker. Pre-fill the masked string the
    // API reads as "keep what is stored"; a blank secret would fail HMAC
    // validation and block every edit until it was re-typed (#4983).
    const headers = webhook.headers ?? [];
    const bearerHeader = authType === 'bearer'
      ? headers.find(header => isAuthorizationHeader(header.key))
      : undefined;
    return {
      name: webhook.name,
      url: webhook.url,
      authType,
      secret: webhook.hasSecret ? MASKED_SECRET : '',
      bearerToken: bearerHeader ? formSecretValue(bearerHeader.value) : '',
      events: webhook.events ?? [],
      payloadVersion: webhook.payloadVersion ?? 1,
      // The bearer Authorization header is edited through the Bearer option,
      // not as a custom header row.
      headers: headers
        .filter(header => header !== bearerHeader)
        .map(header => ({
          key: header.key,
          value: formSecretValue(header.value),
        })),
      enabled: isWebhookActive(webhook)
    };
  };

  /** The window whose text is being sent: the form checks it first, so a second press can come before `submitting`. */
  const sendingRef = useRef<number | null>(null);
  const handleSubmit = async (values: WebhookFormValues) => {
    if (sendingRef.current === openSeq.current) return;
    await lostHook.press(() => send(values));
  };

  const send = async (values: WebhookFormValues) => {
    const seq = openSeq.current;
    sendingRef.current = seq;
    setSubmitting(true);
    const pressedAt = Date.now();
    setFormError(undefined);
    // Who owns a webhook cannot be changed: with another owner it is another webhook.
    const made = madeHook.current && isSameOwner(madeHook.current, values) ? madeHook.current : null;
    const edited = modalMode === 'edit' ? selectedWebhook : made;
    /** What was found after a lost answer was deleted since: it cannot be changed any more. */
    const isGone = (status: number) => status === 404 && modalMode !== 'edit' && made !== null && seq === openSeq.current;

    try {
      const payload = transformFormToPayload(values, edited);
      const url = edited ? `/webhooks/${edited.id}` : '/webhooks';
      const method = edited ? 'PATCH' : 'POST';

      const requestPayload = !edited
        ? values.ownerScope === 'partner'
          ? { ...payload, ownerScope: 'partner' }
          : currentOrgId ? { ...payload, orgId: currentOrgId } : payload
        : payload;

      const save = runAction<Partial<Webhook> | undefined>({
        request: () =>
          fetchWithAuth(url, {
            method,
            body: JSON.stringify(requestPayload)
          }),
        errorFallback: t('longTail.webhooks.WebhooksPage.errors.saveWebhook'),
        onUnauthorized: handleSessionExpired,
        ...(!edited ? { suppressErrorToast: isUnknownOutcome, parseSuccess: requireApiAnswer } : { suppressErrorToast: isGone }),
      });
      const editedId = edited?.id;
      if (editedId) savesRef.current.set(editedId, save.catch(() => undefined));
      try {
        const saved = await save;
        // At once, so that the row does not show the former values until the list is read.
        if (editedId) setWebhooks(prev => prev.map(item => (item.id === editedId ? { ...item, ...saved } : item)));
      } finally {
        if (editedId) savesRef.current.delete(editedId);
      }

      // The window first, then the message, then the list behind them.
      if (seq === openSeq.current) handleCloseModal();
      showToast({
        type: 'success',
        message: !edited
          ? t('longTail.webhooks.WebhooksPage.success.created')
          : t('longTail.webhooks.WebhooksPage.success.updated'),
      });
      void fetchWebhooks({ quiet: true });
    } catch (err) {
      if (!edited && isLostAnswer(err)) {
        // The form was closed meanwhile: nothing waits for the answer, but the person has to know.
        const closed = () => {
          showToast({ type: 'warning', message: t('lostAnswer.closed', { name: values.name }) });
          void fetchWebhooks({ quiet: true });
        };
        if (seq !== openSeq.current) return closed();
        lostHook.begin(async () => {
          const made = await findMade<Webhook & { createdAt?: string; createdBy?: string | null }>({
            pressedAt,
            read: (page, limit) => fetchWithAuth(`/webhooks?page=${page}&limit=${limit}`),
            fits: (row) => row.name === values.name
              && madeBy(row, useAuthStore.getState().user?.id)
              && holds(row, { url: listedUrl(values.url), events: values.events })
              && isSameOwner(row, values) && (row.ownerScope === 'partner' || !currentOrgId || row.orgId === currentOrgId),
            newestFirst: true,
          });
          return made && {
            name: made.name,
            done: () => {
              handleCloseModal();
              showToast({ type: 'success', message: t('lostAnswer.found', { name: made.name }) });
              void fetchWebhooks({ quiet: true });
            },
            keep: () => {
              madeHook.current = made;
              void fetchWebhooks({ quiet: true });
            },
            changes: (now) => isSameOwner(made, now as WebhookFormValues),
          };
        }, closed);
        return;
      }
      if (made && err instanceof ActionError && isGone(err.status)) {
        madeHook.current = null;
        const message = t('lostAnswer.gone', { name: made.name });
        setFormError(message);
        showToast({ type: 'warning', message });
        void fetchWebhooks({ quiet: true });
        return;
      }
      // runAction toasted the failure; also keep the inline message inside the
      // still-open form modal so it sits next to the fields being edited.
      if (err instanceof ActionError) {
        if (err.status !== 401 && seq === openSeq.current) setFormError(err.message);
      } else {
        handleActionError(err, t('longTail.webhooks.WebhooksPage.errors.saveWebhook'));
      }
    } finally {
      if (sendingRef.current === seq) sendingRef.current = null;
      if (seq === openSeq.current) setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!selectedWebhook) return;

    const seq = openSeq.current;
    // The question and the row go at once; the list is read behind them.
    const removeRow = () => {
      if (seq === openSeq.current) handleCloseModal();
      setWebhooks(prev => prev.filter(item => item.id !== selectedWebhook.id));
    };
    setSubmitting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/webhooks/${selectedWebhook.id}`, {
            method: 'DELETE'
          }),
        errorFallback: t('longTail.webhooks.WebhooksPage.errors.deleteWebhook'),
        onUnauthorized: handleSessionExpired,
      });

      removeRow();
      showToast({ type: 'success', message: t('longTail.webhooks.WebhooksPage.success.deleted', { name: selectedWebhook.name }) });
      void fetchWebhooks({ quiet: true });
    } catch (err) {
      // The page error banner is hidden while any modal is open (#3531), so
      // runAction's toast is the feedback; the delete modal stays open on a
      // real failure so the operator can retry or cancel. A 404 means the row
      // is already gone (deleted elsewhere) — retrying can't help, so close
      // the modal and refetch instead of leaving a stale row on screen (sweep A2).
      if (err instanceof ActionError && err.status === 404) {
        removeRow();
        void fetchWebhooks({ quiet: true });
        return;
      }
      handleActionError(err, t('longTail.webhooks.WebhooksPage.errors.deleteWebhook'));
    } finally {
      if (seq === openSeq.current) setSubmitting(false);
    }
  };

  const handleRetryDelivery = async (delivery: WebhookDelivery) => {
    if (!activeWebhookId || retryLocked) return;

    setRetryLocks(locks => ({ ...locks, [activeWebhookId]: {} }));
    try {
      await runAction({
        request: () =>
          fetchWithAuth(
            `/webhooks/${activeWebhookId}/retry/${delivery.id}`,
            { method: 'POST' }
          ),
        errorFallback: t('longTail.webhooks.WebhooksPage.errors.retryDelivery'),
        successMessage: t('longTail.webhooks.WebhooksPage.success.retryQueued'),
        onUnauthorized: handleSessionExpired,
      });

      const readBefore = historyAnswerRef.current;
      setRetryLocks(locks => ({ ...locks, [activeWebhookId]: { readBefore } }));
      if (activeWebhookIdRef.current === activeWebhookId) {
        // The retry is the newest delivery.
        setChosenPage({ webhookId: activeWebhookId, page: 1 });
        reloadDeliveries();
      }
    } catch (err) {
      setRetryLocks(({ [activeWebhookId]: _refused, ...locks }) => locks);
      // A message only: the history that was read is still true.
      handleActionError(err, t('longTail.webhooks.WebhooksPage.errors.retryDelivery'));
    }
  };

  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('longTail.webhooks.WebhooksPage.title'));

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('longTail.webhooks.WebhooksPage.loading')}</p>
        </div>
      </div>
    );
  }

  if (error && webhooks.length === 0 && modalMode === 'closed') {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => void fetchWebhooks()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('longTail.webhooks.WebhooksPage.actions.tryAgain')}
        </button>
      </div>
    );
  }

  const inactiveNote = activeWebhook && !isWebhookActive(activeWebhook)
    ? t('longTail.webhooks.WebhooksPage.details.inactiveNote')
    : undefined;
  const testRuns = Boolean(activeWebhook && testing.has(activeWebhook.id));
  const authSummary = activeWebhook ? webhookFormAuthType(activeWebhook) : 'hmac';

  const authLabel = authSummary === 'bearer' ? t('longTail.webhooks.WebhooksPage.auth.bearerToken') : t('longTail.webhooks.WebhooksPage.auth.hmacSignature');
  const authHeader = authSummary === 'bearer' ? 'Authorization: Bearer ***' : 'X-Breeze-Signature: sha256=***, X-Breeze-Signature-Timestamp';

  const testEventOptions = activeWebhook?.events?.length
    ? activeWebhook.events
    : webhookEventOptions.map(option => option.value);

  const newWebhookButton = canManage ? (
    <button
      type="button"
      onClick={handleCreate}
      className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
    >
      <Plus className="h-4 w-4" />
      {t('longTail.webhooks.WebhooksPage.actions.newWebhook')}
    </button>
  ) : null;

  return (
    <div className="space-y-6">
      {embedded ? (
        <IntegrationPanelHeader
          icon={<WebhookIcon className="h-4 w-4" />}
          title={t('longTail.webhooks.WebhooksPage.title')}
          description={t('longTail.webhooks.WebhooksPage.subtitle')}
          actions={newWebhookButton}
          headingTestId="webhooks-panel-heading"
        />
      ) : (
        <PageHeader
          title={t('longTail.webhooks.WebhooksPage.title')}
          description={t('longTail.webhooks.WebhooksPage.subtitle')}
          actions={newWebhookButton}
        />
      )}

      {error && modalMode === 'closed' && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <div ref={listRef}>
        <WebhookList
          webhooks={webhooks}
          showTitle={!embedded}
          ownerScope={ownerScope}
          onOwnerScopeChange={changeOwnerScope}
          onEdit={canManage ? handleEdit : undefined}
          onDelete={canManage ? handleDelete : undefined}
          onTest={canManage ? handleTest : undefined}
          onToggle={canManage ? handleToggle : undefined}
          onSelect={webhook => setActiveWebhookId(webhook.id)}
          selectedWebhookId={activeWebhookId}
        />
      </div>

      {activeWebhook ? (
        <div className="grid gap-6 2xl:grid-cols-[1.1fr_0.9fr]" data-testid="webhook-details-and-history">
          {/* min-w-0: a column does not grow to its content, so a wide table scrolls in its own box. */}
          <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-lg font-semibold">{t('longTail.webhooks.WebhooksPage.details.title')}</h2>
                <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{activeWebhook.name}</p>
              </div>
              {canManage && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleEdit(activeWebhook)}
                  className="inline-flex h-9 items-center justify-center rounded-md border px-3 text-xs font-medium hover:bg-muted"
                >
                  {t('longTail.webhooks.WebhooksPage.actions.editWebhook')}
                </button>
                <span title={inactiveNote ?? (testRuns ? t('common:states.processing') : undefined)}>
                <button
                  type="button"
                  onClick={() => {
                    if (!testRuns) void whileBusy(activeWebhook.id, setTesting, () => handleTest(activeWebhook, testEvent));
                  }}
                  disabled={Boolean(inactiveNote)}
                  // Not `disabled`, which would drop the focus of the person who pressed it.
                  aria-disabled={testRuns || undefined}
                  className="inline-flex h-9 items-center justify-center gap-2 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                >
                  <Send className="h-3.5 w-3.5" />
                  {t('longTail.webhooks.WebhooksPage.actions.testWebhook')}
                </button>
                </span>
              </div>
              )}
            </div>
            {canManage && inactiveNote && (
              <p className="mt-3 text-sm text-muted-foreground" data-testid="webhook-inactive-note">{inactiveNote}</p>
            )}

            <div className="mt-6">
              <div className="space-y-4">
                <div>
                  <label className="text-sm font-medium">{t('longTail.webhooks.WebhooksPage.details.endpoint')}</label>
                  <div className="mt-2 rounded-md border break-words bg-muted/20 px-3 py-2 text-sm text-muted-foreground">
                    {activeWebhook.url}
                  </div>
                </div>
                {canManage && (
                <div>
                  <label htmlFor="webhook-test-event" className="text-sm font-medium">{t('longTail.webhooks.WebhooksPage.details.testEvent')}</label>
                  <select
                    id="webhook-test-event"
                    value={testEvent}
                    onChange={event => setTestEvent(event.target.value)}
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    {testEventOptions.map(eventType => (
                      <option key={eventType} value={eventType}>
                        {webhookEventLabel(eventType, t)}
                      </option>
                    ))}
                  </select>
                  <p className="mt-2 text-xs text-muted-foreground" data-testid="webhook-test-event-help">
                    {t('longTail.webhooks.WebhooksPage.details.testEventHelp')}
                  </p>
                </div>
                )}
                <div>
                  <label className="text-sm font-medium">{t('longTail.webhooks.WebhooksPage.details.authentication')}</label>
                  <div className="mt-2 space-y-1 rounded-md border bg-muted/20 px-3 py-2 text-sm">
                    <p className="font-medium">{authLabel}</p>
                    <p className="text-xs text-muted-foreground">
                      {t('longTail.webhooks.WebhooksPage.auth.header', { header: authHeader })}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="min-w-0">
            <StateRegion label={t('longTail.webhooks.WebhookDeliveryHistory.title')}>
            {history.error ? (
              <ErrorState
                title={t('longTail.webhooks.WebhooksPage.errors.loadDeliveries')}
                message={history.error.message}
                kind={history.error.kind === 'timeout' ? 'timeout' : 'error'}
                onRetry={history.error.retryable ? reloadDeliveries : undefined}
                testId="webhook-deliveries-error"
              />
            ) : !history.answer || deliveriesGone ? (
              <div className="flex items-center justify-center rounded-lg border bg-card p-6 shadow-xs">
                <div className="text-center">
                  <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                  <p className="mt-3 text-sm text-muted-foreground">{t('longTail.webhooks.WebhooksPage.loadingDeliveryHistory')}</p>
                </div>
              </div>
            ) : (
              <WebhookDeliveryHistory
                showOrganization={Boolean(activeWebhook.partnerId)}
                deliveries={deliveries}
                total={deliveriesTotal}
                busy={history.loading}
                retryLocked={retryLocked}
                // Beyond the first page it stays, also over few rows: it leads back to the last page.
                pager={(deliveriesTotal > DELIVERIES_PER_PAGE || deliveriesPage > 1) && (
                  <ListPager
                    page={shownPage(deliveriesPage, DELIVERIES_PER_PAGE, deliveriesTotal, history.loading)}
                    pageSize={DELIVERIES_PER_PAGE}
                    pageSizes={[DELIVERIES_PER_PAGE]}
                    total={deliveriesTotal}
                    pageRowCount={deliveries.length}
                    onPageChange={page => setChosenPage({ webhookId: activeWebhookId, page })}
                    onPageSizeChange={() => {}}
                    busy={history.loading}
                    testId="webhook-deliveries-pager"
                  />
                )}
                onRetry={canManage ? handleRetryDelivery : undefined}
                retryDisabledReason={inactiveNote}
                hasCountedDeliveries={(activeWebhook.successCount ?? 0) + (activeWebhook.failureCount ?? 0) > 0}
              />
            )}
            </StateRegion>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border bg-card p-6 text-center text-sm text-muted-foreground">
          {t('longTail.webhooks.WebhooksPage.emptySelection')}
        </div>
      )}

      {(modalMode === 'create' || modalMode === 'edit') && (
        // WebhookForm draws its own card, so the dialog panel stays transparent
        // rather than nesting a card in a card.
        <Dialog
          open
          onClose={handleCloseModal}
          title={modalMode === 'create' ? t('longTail.webhooks.WebhooksPage.modal.createTitle') : t('longTail.webhooks.WebhooksPage.modal.editTitle')}
          labelledBy={FORM_TITLE_ID}
          maxWidth="3xl"
          alignTop
          className="!border-0 !bg-transparent !shadow-none"
        >
          <div className="mb-4 flex items-center justify-between">
            <h2 id={FORM_TITLE_ID} className="text-xl font-bold">
              {modalMode === 'create' ? t('longTail.webhooks.WebhooksPage.modal.createTitle') : t('longTail.webhooks.WebhooksPage.modal.editTitle')}
            </h2>
          </div>
          {formError && (
            <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {formError}
            </div>
          )}
          <WebhookForm
            isEditing={modalMode === 'edit'}
            onSubmit={handleSubmit}
            onCancel={handleCloseModal}
            defaultValues={
              modalMode === 'edit' && selectedWebhook
                ? transformWebhookToForm(selectedWebhook)
                : undefined
            }
            submitLabel={modalMode === 'create' ? t('longTail.webhooks.WebhooksPage.actions.createWebhook') : t('longTail.webhooks.WebhooksPage.actions.saveChanges')}
            loading={submitting}
            lost={lostHook}
          />
        </Dialog>
      )}

      {modalMode === 'delete' && selectedWebhook && (
        // Dialog rather than ConfirmDialog: the confirm copy bolds the webhook
        // name through <Trans>, and ConfirmDialog's message is plain text.
        <Dialog
          open
          onClose={handleCloseModal}
          title={t('longTail.webhooks.WebhooksPage.delete.title')}
          labelledBy={DELETE_TITLE_ID}
          maxWidth="md"
          className="p-6"
        >
          <h2 id={DELETE_TITLE_ID} className="text-lg font-semibold">{t('longTail.webhooks.WebhooksPage.delete.title')}</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            <Trans
              i18nKey="longTail.webhooks.WebhooksPage.delete.confirm"
              ns="common"
              values={{ name: selectedWebhook.name }}
              components={{ strong: <span className="font-medium" /> }}
            />
          </p>
          <div className="mt-6 flex justify-end gap-3">
            <button
              type="button"
              onClick={handleCloseModal}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={handleConfirmDelete}
              disabled={submitting}
              className="inline-flex h-10 items-center justify-center rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? t('longTail.webhooks.WebhooksPage.actions.deleting') : t('common:actions.delete')}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
