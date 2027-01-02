import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  PartnerMailStreamValue,
  SendingDomainDto,
  SendingDomainsListResponse,
} from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { handleActionError } from '../../lib/runAction';
import { dispatchTrustDenied } from '../../lib/trustProbation';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { useListFocus } from '../shared/list/useListFocus';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion } from '../shared/states/StateRegion';
import {
  createSendingDomain,
  deleteSenderIdentity,
  fetchSendingDomains,
  removeSendingDomain,
  requestSendingDomainCheck,
  sendSendingDomainTest,
  upsertSenderIdentity,
} from '../../lib/api/sendingDomains';
import AddDomainForm from './sendingDomains/AddDomainForm';
import DomainStatusPanel from './sendingDomains/DomainStatusPanel';
import SenderIdentitiesForm from './sendingDomains/SenderIdentitiesForm';
import TestSendControl from './sendingDomains/TestSendControl';
import { isTabVisible, isTrustLock, lockedCopySuffix, pollIntervalMs } from './sendingDomains/domainView';
import '@/lib/i18n';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';

/** How long the result of a test message is waited for. */
const TEST_RESULT_WAIT_MS = 120_000;

const withDomain = (
  shown: SendingDomainsListResponse,
  id: string,
  answer: Partial<SendingDomainDto>,
): SendingDomainsListResponse => ({
  ...shown,
  domains: shown.domains.map((d) => (d.id === id ? { ...d, ...answer } : d)),
});

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

interface InboundState {
  configured: boolean;
  address: string | null;
}

/**
 * Custom sender addresses (spec §10). Self-saving: every control persists
 * itself, so the Partner Settings page's global Save button does not apply.
 *
 * The tab owns the only state in this feature — the list, the poll timer and a
 * single `busy` flag — and hands plain data to the presentational children.
 * Polling follows spec §10: 2 s while provisioning, 15 s while waiting for DNS
 * (or while a removal or test send is in flight), nothing once everything has
 * settled. It stops on unmount and while the browser tab is hidden, so a
 * forgotten tab never holds a 2-second loop open.
 */
export default function PartnerSendingDomainTab() {
  const { t } = useTranslation('settings');
  const mayChange = useMayChange('organizations', 'write', { partnerWide: true });
  const [data, setData] = useState<SendingDomainsListResponse | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [inbound, setInbound] = useState<InboundState>({ configured: false, address: null });
  const [confirmRemove, setConfirmRemove] = useState<SendingDomainDto | null>(null);

  // The server only queues a test message, and stores nothing before its result: until a reading
  // brings a newer one, the test is shown as pending, is read for, and cannot be sent again.
  const [tests, setTests] = useState<Record<string, { lastTestAt: string | null; until: number }>>({});
  const shownDomains = useMemo(
    () => (data?.domains ?? []).map((d) => {
      const sent = tests[d.id];
      return sent && sent.lastTestAt === d.lastTestAt && nowMs < sent.until ? { ...d, lastTestStatus: 'pending' as const } : d;
    }),
    [data, tests, nowMs],
  );

  // The answer of a reading counts only while no newer one was started.
  const readSeq = useRef(0);
  const load = useCallback(async (showSpinner: boolean) => {
    const seq = ++readSeq.current;
    if (showSpinner) setLoading(true);
    try {
      const result = await fetchSendingDomains();
      if (seq !== readSeq.current) return;
      setNowMs(Date.now());
      if (!result.supported) {
        setUnsupported(true);
        setData(null);
      } else {
        setUnsupported(false);
        setData(result.data);
      }
      setLoadFailed(false);
    } catch {
      if (seq === readSeq.current) setLoadFailed(true);
    } finally {
      if (showSpinner) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(true);
    // Best-effort: the inbound address decides which "where replies go" copy the
    // support stream gets (spec §8.5). A failure just means the conservative
    // no-inbound wording, never a broken tab.
    fetchWithAuth('/ticket-config')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('ticket config unavailable'))))
      .then((body: { data?: { inbound?: { domainConfigured?: boolean; address?: string | null } } }) => {
        const cfg = body.data?.inbound;
        setInbound({ configured: cfg?.domainConfigured === true, address: cfg?.address ?? null });
      })
      .catch(() => setInbound({ configured: false, address: null }));
  }, [load]);

  // One timer per version of the list. `load` replaces it, which re-runs this
  // effect and re-arms — so there is never more than one timer in flight.
  useEffect(() => {
    const interval = pollIntervalMs(shownDomains);
    if (interval === null) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const arm = () => {
      if (cancelled || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (cancelled || document.visibilityState === 'hidden') return;
        void load(false);
      }, interval);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') arm();
    };

    arm();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [shownDomains, load]);

  const maxDomains = data?.capability.maxDomains ?? 0;

  /** `stored` puts the answer into what is shown: the controls are free at once, and the list is read behind them. */
  const run = useCallback(
    async <T,>(
      action: () => Promise<T>,
      fallbackKey: string,
      stored: (shown: SendingDomainsListResponse, answer: T) => SendingDomainsListResponse,
    ): Promise<boolean> => {
      setBusy(true);
      try {
        const answer = await action();
        setData((shown) => shown && stored(shown, answer));
        void load(false);
        return true;
      } catch (err) {
        // 401 is the auth redirect's business; a non-ActionError has not been
        // toasted yet; an ActionError already has (lib/runAction.ts:196).
        handleActionError(err, t(/* i18n-dynamic */ `partnerSendingDomains.${fallbackKey}`));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [load, t],
  );

  const handleAdd = (domain: string) =>
    run(
      () => createSendingDomain({ domain, maxDomains, onUnauthorized: UNAUTHORIZED }),
      'errorAddFailed',
      (shown, added) => ({ ...shown, domains: [...shown.domains.filter((d) => d.id !== added.id), added] }),
    );

  const handleCheck = (domainId: string) => {
    void run(
      () => requestSendingDomainCheck({ domainId, maxDomains, onUnauthorized: UNAUTHORIZED }),
      'errorCheckFailed',
      (shown, checked) => withDomain(shown, domainId, checked),
    );
  };

  const handleRemove = (domain: SendingDomainDto) => setConfirmRemove(domain);

  const confirmRemoveDomain = () => {
    if (!confirmRemove) return;
    const { id } = confirmRemove;
    void run(
      () => removeSendingDomain({ domainId: id, maxDomains, onUnauthorized: UNAUTHORIZED }),
      'errorRemoveFailed',
      (shown) => withDomain(shown, id, { status: 'removing' }),
    ).then((removing) => { if (removing) setConfirmRemove(null); });
  };

  const handleSaveIdentity = (input: {
    stream: PartnerMailStreamValue; sendingDomainId: string;
    localPart: string; displayName: string | null; replyTo: string | null;
  }) => {
    void run(
      () => upsertSenderIdentity({ ...input, maxDomains, onUnauthorized: UNAUTHORIZED }),
      'errorIdentityFailed',
      (shown, saved) => ({ ...shown, identities: [...shown.identities.filter((i) => i.stream !== input.stream), saved] }),
    );
  };

  const handleClearIdentity = (stream: PartnerMailStreamValue) => {
    void run(
      () => deleteSenderIdentity({ stream, maxDomains, onUnauthorized: UNAUTHORIZED }),
      'errorIdentityFailed',
      (shown) => ({ ...shown, identities: shown.identities.filter((i) => i.stream !== stream) }),
    );
  };

  const handleTest = (domainId: string) => {
    const lastTestAt = data?.domains.find((d) => d.id === domainId)?.lastTestAt ?? null;
    void run(
      async () => {
        await sendSendingDomainTest({ domainId, maxDomains, onUnauthorized: UNAUTHORIZED });
        setTests((sent) => ({ ...sent, [domainId]: { lastTestAt, until: Date.now() + TEST_RESULT_WAIT_MS } }));
      },
      'errorTestFailed',
      (shown) => shown,
    );
  };

  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('partnerSendingDomains.title'));

  // Stays mounted around the states and the content, so that Retry keeps the focus.
  const region = (content: ReactNode) => <StateRegion label={t('partnerSendingDomains.title')}>{content}</StateRegion>;

  if (loading) {
    return region(
      <p className="text-sm text-muted-foreground" data-state-loading="" data-testid="sending-domains-loading">
        {t('common:states.loading')}
      </p>,
    );
  }

  if (loadFailed && !data) {
    return region(
      <ReadFailed
        message={t('partnerSendingDomains.loadFailed')}
        onRetry={() => load(true)}
        testId="sending-domains-error"
        retryTestId="sending-domains-retry"
      />,
    );
  }

  // Defensive: the page already hides the tab when the instance has no provider.
  if (unsupported || !data || !isTabVisible(data.capability)) return null;

  const { capability, identities } = data;
  const domains = shownDomains;
  const trustLock = isTrustLock(capability);

  const showVerification = () => {
    const handled = dispatchTrustDenied({
      error: capability.reason === 'restricted' ? 'TRUST_RESTRICTED' : 'TRUST_PROBATION',
      capability: 'custom_sending_domain',
      reason: capability.reason ?? 'probation_default_deny',
      reviewRequested: false,
      meetingUrl: null,
    });
    if (!handled) {
      showToast({
        type: 'error',
        message: t(/* i18n-dynamic */ `partnerSendingDomains.${lockedCopySuffix(capability)}`),
      });
    }
  };

  return region(
    <div ref={listRef} className="max-w-3xl space-y-4" data-testid="partner-sending-domains-tab">
      {/* A reading after the first one failed: what was read before stays. */}
      {loadFailed && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={() => load(false)}
          testId="sending-domains-stale"
          retryTestId="sending-domains-stale-retry"
        />
      )}
      <section className="rounded-lg border p-4">
        <h3 className="mb-1 text-sm font-semibold">{t('partnerSendingDomains.title')}</h3>
        <p className="text-xs text-muted-foreground">{t('partnerSendingDomains.description')}</p>
        {!capability.verifiesByDns && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="sending-domains-static-note">
            {t('partnerSendingDomains.staticNote')}
          </p>
        )}
      </section>

      {!capability.eligible ? (
        <section className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4" data-testid="sending-domains-locked">
          <p className="text-sm font-semibold">{t('partnerSendingDomains.lockedTitle')}</p>
          <p className="mt-1 text-xs" data-testid="sending-domains-locked-reason">
            {t(/* i18n-dynamic */ `partnerSendingDomains.${lockedCopySuffix(capability)}`)}
          </p>
          {trustLock && (
            <button
              type="button"
              onClick={showVerification}
              className="mt-3 rounded-md border px-2.5 py-1.5 text-sm"
              data-testid="sending-domains-locked-trust"
            >
              {t('partnerSendingDomains.lockedShowVerification')}
            </button>
          )}
        </section>
      ) : (
        <>
          <ReadOnlyNote allowed={mayChange} className="" />
          <AddDomainForm
            disabled={!mayChange || busy || domains.length >= capability.maxDomains}
            showRecommendation={domains.length === 0}
            onAdd={handleAdd}
          />

          {domains.map((d) => (
            <div key={d.id} data-focus-row={d.id}>
              <DomainStatusPanel
                domain={d}
                verifiesByDns={capability.verifiesByDns}
                busy={!mayChange || busy}
                nowMs={nowMs}
                onCheckNow={handleCheck}
                onRemove={handleRemove}
              >
                <TestSendControl domain={d} busy={!mayChange || busy} onSend={handleTest} />
              </DomainStatusPanel>
            </div>
          ))}

          <SenderIdentitiesForm
            domains={domains}
            identities={identities}
            inbound={inbound}
            busy={!mayChange || busy}
            onSave={handleSaveIdentity}
            onClear={handleClearIdentity}
          />
        </>
      )}

      <ConfirmDialog
        open={confirmRemove !== null}
        onClose={() => setConfirmRemove(null)}
        onConfirm={confirmRemoveDomain}
        title={t('partnerSendingDomains.removeTitle')}
        message={
          confirmRemove
            ? (confirmRemove.providerManaged
                ? t('partnerSendingDomains.removeConfirm', { domain: confirmRemove.domain })
                : t('partnerSendingDomains.removeConfirmUnmanaged', { domain: confirmRemove.domain }))
            : ''
        }
        confirmLabel={t('common:actions.remove')}
        variant="destructive"
        isLoading={busy}
        confirmTestId="sending-domains-remove-confirm"
      />
    </div>,
  );
}
