import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FlaskConical } from 'lucide-react';
import type { AdminPartnerPreviewRow, AdminPreviewFeatureRow, HiddenFeatureKey } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import { useHashState } from '@/lib/useHashState';
import { replaceUrl } from '@/lib/replaceUrl';
import { formatDate } from '@/lib/dateTimeFormat';
import { useStableT } from '@/lib/i18n/useStableT';
import { showToast } from '../shared/Toast';
import { PageHeader } from '../shared/PageHeader';
import { ResponsiveTable, DataCard, CardField } from '../shared/ResponsiveTable';
import { EmptyState } from '../shared/EmptyState';
import AccessDenied from '../shared/AccessDenied';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { Switch } from '../shared/Switch';
import { OrgCombobox, type OrgComboboxOption } from '../billing/shared/OrgCombobox';
import { SwitchOffPreviewDialog, SwitchOnPreviewDialog } from './PreviewFeatureDialogs';
// Initializes the shared i18next singleton before any island renders translated text.
import '../../lib/i18n';

type PartnerRef = { id: string; name: string };
type PartnerDetail = { partner: PartnerRef; rows: AdminPartnerPreviewRow[] };
type LoadState = 'loading' | 'ready' | 'error';
type PendingChange = { partnerId: string; partnerName: string; key: HiddenFeatureKey; mode: 'on' | 'off' };

const PARTNER_SEARCH_LIMIT = 25;
const SEARCH_DEBOUNCE_MS = 250;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `#partner=<uuid>` → the uuid; anything else → no partner selected. */
function parsePartnerHash(hash: string): string | undefined {
  const id = new URLSearchParams(hash).get('partner');
  return id && UUID_RE.test(id) ? id : undefined;
}

const TH_CLASS = 'px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground';
const ERROR_BANNER_CLASS =
  'flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive';
// The quiet underline link of shared/EntityLink.tsx, on a button: a partner has no record page
// here, and choosing one selects it on this page.
const PARTNER_LINK_CLASS =
  'inline-flex min-h-[24px] max-w-full items-center rounded-sm text-foreground underline underline-offset-4 decoration-border ' +
  'hover:decoration-current focus-visible:decoration-current focus-visible:outline-none ' +
  'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';

/**
 * Administration → Preview features (#13604). A platform administrator switches a
 * preview feature (one that is not finished) on or off for one partner, with a
 * written reason. Writes need MFA and are audited against the target partner.
 *
 * Every row's controls follow the API's own flags (`partnerPreviewable`,
 * `serverWide`, `enabled`), never a list compiled into the web bundle, so a key
 * becomes switchable here exactly when the server allows it.
 */
export default function PreviewFeaturesAdmin() {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t);

  const [features, setFeatures] = useState<AdminPreviewFeatureRow[] | null>(null);
  const [featuresState, setFeaturesState] = useState<LoadState>('loading');
  const [forbidden, setForbidden] = useState(false);

  const [partnerId, setPartnerId] = useHashState<string>('', parsePartnerHash);
  const [partnerDetail, setPartnerDetail] = useState<PartnerDetail | null>(null);
  const [partnerState, setPartnerState] = useState<LoadState>('loading');
  const [partnerNotice, setPartnerNotice] = useState<string | null>(null);
  const [pickedName, setPickedName] = useState<PartnerRef | null>(null);
  const partnerSeq = useRef(0);

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PartnerRef[]>([]);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);

  const [pending, setPending] = useState<PendingChange | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusAfterAction(pageRef);

  const loadFeatures = useCallback(async () => {
    setFeaturesState('loading');
    try {
      const response = await fetchWithAuth('/admin/preview-features');
      if (response.status === 403) {
        setForbidden(true);
        return;
      }
      if (!response.ok) throw new Error(`status ${response.status}`);
      const body = (await response.json()) as { data?: AdminPreviewFeatureRow[] };
      if (!Array.isArray(body.data)) throw new Error('malformed body');
      setFeatures(body.data);
      setFeaturesState('ready');
    } catch {
      // A refresh that fails keeps the rows already shown; the banner says the read failed.
      setFeaturesState('error');
    }
  }, []);

  useEffect(() => {
    void loadFeatures();
  }, [loadFeatures]);

  const clearSelection = useCallback(() => {
    replaceUrl(`${window.location.pathname}${window.location.search}`);
    setPartnerId('');
  }, [setPartnerId]);

  const selectPartner = useCallback(
    (partner: PartnerRef) => {
      setPartnerNotice(null);
      setPickedName(partner);
      window.location.hash = `partner=${partner.id}`;
      setPartnerId(partner.id);
    },
    [setPartnerId],
  );

  const loadPartner = useCallback(
    async (id: string) => {
      const seq = ++partnerSeq.current;
      setPartnerState('loading');
      try {
        const response = await fetchWithAuth(`/admin/partners/${encodeURIComponent(id)}/preview-features`);
        if (seq !== partnerSeq.current) return;
        if (response.status === 403) {
          setForbidden(true);
          return;
        }
        if (response.status === 404) {
          setPartnerNotice(stableT('previewFeatures.errors.partnerNotFound'));
          clearSelection();
          return;
        }
        if (!response.ok) throw new Error(`status ${response.status}`);
        const body = (await response.json()) as { partner?: PartnerRef; data?: AdminPartnerPreviewRow[] };
        if (seq !== partnerSeq.current) return;
        if (!body.partner || !Array.isArray(body.data)) throw new Error('malformed body');
        setPartnerDetail({ partner: body.partner, rows: body.data });
        setPartnerState('ready');
      } catch {
        if (seq === partnerSeq.current) setPartnerState('error');
      }
    },
    [stableT, clearSelection],
  );

  useEffect(() => {
    setPartnerDetail(null);
    if (!partnerId) {
      partnerSeq.current += 1; // drop any read still in flight for the previous partner
      return;
    }
    void loadPartner(partnerId);
  }, [partnerId, loadPartner]);

  // Partner search for the picker: the server filters by name. Typing is debounced;
  // the first read (empty query) runs at once. One request per settled query.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(
      async () => {
        try {
          const params = new URLSearchParams();
          const search = query.trim();
          if (search) params.set('search', search);
          params.set('limit', String(PARTNER_SEARCH_LIMIT));
          const response = await fetchWithAuth(`/admin/partners?${params.toString()}`);
          if (!response.ok) throw new Error(`status ${response.status}`);
          const body = (await response.json()) as { data?: PartnerRef[] };
          if (cancelled) return;
          setSearchResults((body.data ?? []).map(({ id, name }) => ({ id, name })));
          setSearchFailed(false);
        } catch (err) {
          if (cancelled) return;
          // An empty list would read as "no partners match": say the search failed.
          console.error('[preview-features] partner search failed', err instanceof Error ? err.message : err);
          setSearchResults([]);
          setSearchFailed(true);
        }
      },
      query ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, searchAttempt]);

  const currentDetail = partnerDetail && partnerDetail.partner.id === partnerId ? partnerDetail : null;
  const partnerRowsByKey = useMemo(
    () => (currentDetail ? new Map(currentDetail.rows.map((row) => [row.key, row])) : null),
    [currentDetail],
  );

  const selectedName = useMemo(() => {
    if (!partnerId) return '';
    if (currentDetail) return currentDetail.partner.name;
    if (pickedName?.id === partnerId) return pickedName.name;
    const known =
      searchResults.find((p) => p.id === partnerId) ??
      features?.flatMap((f) => f.partners).find((p) => p.id === partnerId);
    return known?.name ?? partnerId;
  }, [partnerId, currentDetail, pickedName, searchResults, features]);

  // Server-search mode: the options are shown as given, the selected partner first.
  const pickerOptions = useMemo<OrgComboboxOption[]>(() => {
    const rest = searchResults.filter((p) => p.id !== partnerId);
    return partnerId ? [{ id: partnerId, name: selectedName }, ...rest] : rest;
  }, [searchResults, partnerId, selectedName]);

  const featureText = (row: AdminPreviewFeatureRow) => ({
    name: t(/* i18n-dynamic */ `previewFeatures.features.${row.key}.name`, { defaultValue: row.name }),
    description: t(/* i18n-dynamic */ `previewFeatures.features.${row.key}.description`, {
      defaultValue: row.description,
    }),
  });

  const mfaFriendly = (code: string) => {
    if (code === 'MFA_REQUIRED') return t('previewFeatures.errors.mfaRequired');
    if (code === 'not_partner_previewable') return t('previewFeatures.errors.notPreviewable');
    if (code === 'unknown_preview_feature') return t('previewFeatures.errors.unknownFeature');
    return undefined;
  };

  const applyChange = async (change: PendingChange, reason: string) => {
    if (submitting) return;
    const feature = features?.find((f) => f.key === change.key);
    const vars = { feature: feature ? featureText(feature).name : change.key, partner: change.partnerName };
    setSubmitting(true);
    try {
      const result = await runAction<{ data: AdminPartnerPreviewRow | null; warning?: string }>({
        request: () =>
          fetchWithAuth(
            `/admin/partners/${encodeURIComponent(change.partnerId)}/preview-features/${encodeURIComponent(change.key)}`,
            { method: change.mode === 'on' ? 'PUT' : 'DELETE', body: JSON.stringify({ reason }) },
          ),
        parseSuccess: (data) => data as { data: AdminPartnerPreviewRow | null; warning?: string },
        successMessage:
          change.mode === 'on' ? t('previewFeatures.notice.on', vars) : t('previewFeatures.notice.off', vars),
        errorFallback: t('previewFeatures.errors.save'),
        friendly: mfaFriendly,
      });
      setPending(null);
      const saved = result.data;
      if (saved) {
        setPartnerDetail((prev) =>
          prev && prev.partner.id === change.partnerId
            ? { ...prev, rows: prev.rows.map((row) => (row.key === saved.key ? saved : row)) }
            : prev,
        );
      } else if (change.partnerId === partnerId) {
        // Saved, but the API could not read the row back: read the partner again.
        void loadPartner(change.partnerId);
      }
      void loadFeatures();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('previewFeatures.errors.save') });
        return;
      }
      if (err.status === 404 && err.code === undefined) {
        // The partner is gone (already toasted): drop the selection.
        setPending(null);
        setPartnerNotice(t('previewFeatures.errors.partnerNotFound'));
        clearSelection();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const serverCount = features?.filter((f) => f.serverWide).length ?? 0;
  const header = (
    <PageHeader
      icon={<FlaskConical className="h-5 w-5" />}
      title={t('previewFeatures.title')}
      description={t('previewFeatures.description')}
      actions={
        features ? (
          <span className="text-sm text-muted-foreground" data-testid="preview-server-count">
            {t('previewFeatures.serverCount', { count: serverCount })}
          </span>
        ) : undefined
      }
    />
  );

  if (forbidden) {
    return (
      <div ref={pageRef} className="space-y-6 p-6">
        {header}
        <AccessDenied message={t('previewFeatures.accessDenied')} />
      </div>
    );
  }

  const showPartnerColumns = partnerRowsByKey !== null;
  const noneText = t('previewFeatures.switchedOn.none');

  const renderEveryone = (row: AdminPreviewFeatureRow, testId?: string) => (
    <span data-testid={testId}>
      {row.serverWide ? t('previewFeatures.everyone.on') : t('previewFeatures.everyone.off')}
    </span>
  );

  const renderThisPartner = (row: AdminPreviewFeatureRow, surface: 'table' | 'card'): ReactNode => {
    const partnerRow = partnerRowsByKey?.get(row.key);
    if (!partnerRow) return null;
    const prefix = surface === 'table' ? 'preview' : 'preview-card';
    if (partnerRow.serverWide) {
      return <span data-testid={`${prefix}-partner-${row.key}`}>{t('previewFeatures.thisPartner.onForAll')}</span>;
    }
    // A stored grant whose key is no longer previewable can still be switched off.
    if (partnerRow.partnerPreviewable || partnerRow.enabled) {
      return (
        <Switch
          checked={partnerRow.enabled}
          disabled={submitting}
          testId={`${prefix}-switch-${row.key}`}
          ariaLabel={t('previewFeatures.thisPartner.switchLabel', { feature: featureText(row).name })}
          onToggle={() => {
            // The switch of a stored grant that can no longer be previewed goes with its window.
            keepFocus();
            setPending({
              partnerId,
              partnerName: selectedName,
              key: row.key,
              mode: partnerRow.enabled ? 'off' : 'on',
            });
          }}
        />
      );
    }
    return <span data-testid={`${prefix}-partner-${row.key}`}>{t('previewFeatures.thisPartner.notYet')}</span>;
  };

  const renderSwitchedOn = (row: AdminPreviewFeatureRow, surface: 'table' | 'card'): ReactNode => {
    const partnerRow = partnerRowsByKey?.get(row.key);
    const testId = `${surface === 'table' ? 'preview' : 'preview-card'}-switched-on-${row.key}`;
    if (!partnerRow?.enabled) return <span data-testid={testId}>{noneText}</span>;
    const who =
      partnerRow.enabledBy?.name?.trim() ||
      partnerRow.enabledBy?.email?.trim() ||
      t('previewFeatures.switchedOn.unknownUser');
    const line = t('previewFeatures.switchedOn.line', {
      who,
      date: formatDate(partnerRow.enabledAt, { fallback: noneText }),
      reason: partnerRow.reason ?? '',
    });
    return (
      <span data-testid={testId} title={line} className="block max-w-xs truncate">
        {line}
      </span>
    );
  };

  const renderFeature = (row: AdminPreviewFeatureRow) => {
    const text = featureText(row);
    return (
      <>
        <div className="font-medium text-foreground">{text.name}</div>
        <div className="text-xs text-muted-foreground">{text.description}</div>
      </>
    );
  };

  const pendingFeature = pending ? features?.find((f) => f.key === pending.key) : undefined;
  const pendingText = pendingFeature ? featureText(pendingFeature) : { name: pending?.key ?? '', description: '' };
  const dialogProps = {
    feature: pendingText,
    partnerName: pending?.partnerName ?? '',
    onClose: () => {
      if (!submitting) setPending(null);
    },
    onConfirm: (reason: string) => {
      if (pending) void applyChange(pending, reason);
    },
    isLoading: submitting,
  };

  return (
    <div ref={pageRef} className="space-y-6 p-6">
      {header}

      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium text-foreground">{t('previewFeatures.partnerLabel')}</span>
        <div className="w-80 max-w-full">
          <OrgCombobox
            options={pickerOptions}
            value={partnerId}
            onSelect={(id) => {
              const option = pickerOptions.find((p) => p.id === id);
              if (option) selectPartner(option);
            }}
            onQueryChange={setQuery}
            searchPlaceholder={t('previewFeatures.searchPartners')}
            label={t('previewFeatures.partnerLabel')}
            testId="preview-partner-picker"
          />
        </div>
      </div>

      {searchFailed && (
        <div className={ERROR_BANNER_CLASS} role="alert" data-testid="preview-partner-search-error">
          <span>{t('previewFeatures.errors.search')}</span>
          <button
            type="button"
            onClick={() => setSearchAttempt((n) => n + 1)}
            className="rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium hover:bg-destructive/10"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {partnerNotice && (
        <div className={ERROR_BANNER_CLASS} role="alert" data-testid="preview-partner-error">
          <span>{partnerNotice}</span>
        </div>
      )}
      {partnerId && partnerState === 'error' && (
        <div className={ERROR_BANNER_CLASS} role="alert" data-testid="preview-partner-load-error">
          <span>{t('previewFeatures.errors.loadPartner')}</span>
          <button
            type="button"
            onClick={() => void loadPartner(partnerId)}
            className="rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium hover:bg-destructive/10"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {featuresState === 'error' && (
        <div className={ERROR_BANNER_CLASS} role="alert" data-testid="preview-load-error">
          <span>{t('previewFeatures.errors.load')}</span>
          <button
            type="button"
            onClick={() => void loadFeatures()}
            className="rounded-md border border-destructive/40 px-2 py-1 text-xs font-medium hover:bg-destructive/10"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}

      {!partnerId ? (
        <EmptyState
          size="sm"
          testId="preview-no-partner"
          title={t('previewFeatures.noPartner.title')}
          description={t('previewFeatures.noPartner.description')}
        />
      ) : (
        partnerState === 'loading' &&
        !currentDetail && <p className="text-sm text-muted-foreground">{t('common:states.loading')}</p>
      )}

      {features === null ? (
        featuresState === 'loading' && <p className="text-sm text-muted-foreground">{t('common:states.loading')}</p>
      ) : (
        <ResponsiveTable
          table={
            <table className="w-full text-sm">
              <thead className="bg-muted/40">
                <tr>
                  <th scope="col" className={TH_CLASS}>{t('previewFeatures.columns.feature')}</th>
                  <th scope="col" className={TH_CLASS}>{t('previewFeatures.columns.everyone')}</th>
                  {showPartnerColumns && (
                    <>
                      <th scope="col" className={TH_CLASS}>{t('previewFeatures.columns.thisPartner')}</th>
                      <th scope="col" className={TH_CLASS}>{t('previewFeatures.columns.switchedOn')}</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y">
                {features.map((row) => (
                  <tr key={row.key} data-testid={`preview-row-${row.key}`}>
                    <td className="px-4 py-3 align-top">{renderFeature(row)}</td>
                    <td className="px-4 py-3 align-top">{renderEveryone(row, `preview-everyone-${row.key}`)}</td>
                    {showPartnerColumns && (
                      <>
                        <td className="px-4 py-3 align-top">{renderThisPartner(row, 'table')}</td>
                        <td className="px-4 py-3 align-top text-muted-foreground">{renderSwitchedOn(row, 'table')}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          }
          cards={features.map((row) => (
            <DataCard key={row.key}>
              <div className="mb-2">{renderFeature(row)}</div>
              <div className="space-y-1">
                <CardField label={t('previewFeatures.columns.everyone')}>{renderEveryone(row)}</CardField>
                {showPartnerColumns && (
                  <>
                    <CardField label={t('previewFeatures.columns.thisPartner')}>{renderThisPartner(row, 'card')}</CardField>
                    <CardField label={t('previewFeatures.columns.switchedOn')}>{renderSwitchedOn(row, 'card')}</CardField>
                  </>
                )}
              </div>
            </DataCard>
          ))}
        />
      )}

      {features && (
        <section className="space-y-3" data-testid="preview-where" aria-labelledby="preview-where-title">
          <h2 id="preview-where-title" className="text-base font-semibold">
            {t('previewFeatures.where.title')}
          </h2>
          <ul className="divide-y rounded-md border bg-card">
            {features.map((row) => (
              <li key={row.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3 text-sm">
                <span className="font-medium text-foreground">{featureText(row).name}</span>
                {row.serverWide ? (
                  <span className="text-muted-foreground">{t('previewFeatures.where.serverWide')}</span>
                ) : row.partnerPreviewable || row.partners.length > 0 ? (
                  <>
                    <span className="text-muted-foreground" data-testid={`preview-where-count-${row.key}`}>
                      {t('previewFeatures.where.partnerCount', { count: row.partners.length })}
                    </span>
                    {row.partners.map((partner) => (
                      <button
                        key={partner.id}
                        type="button"
                        className={PARTNER_LINK_CLASS}
                        data-print="keep"
                        aria-current={partner.id === partnerId ? 'true' : undefined}
                        data-testid={`preview-where-partner-${row.key}-${partner.id}`}
                        onClick={() => selectPartner(partner)}
                      >
                        <span className="min-w-0 truncate">{partner.name}</span>
                      </button>
                    ))}
                  </>
                ) : (
                  <span className="text-muted-foreground">{t('previewFeatures.where.serverOnly')}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <SwitchOnPreviewDialog open={pending?.mode === 'on'} {...dialogProps} />
      <SwitchOffPreviewDialog open={pending?.mode === 'off'} {...dialogProps} />
    </div>
  );
}
