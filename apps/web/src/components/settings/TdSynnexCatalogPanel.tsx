import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Plug } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import PermissionFieldset, { useMayChange } from './PermissionFieldset';
import { useStableT } from '@/lib/i18n/useStableT';
import { runAction, handleActionError } from '../../lib/runAction';
import { isApiFailure, extractApiError } from '../../lib/apiError';
import { showToast } from '../shared/Toast';
import { SearchBox } from '../shared/filter/SearchBox';
import { ErrorState } from '../shared/states/ErrorState';
import { StateRegion } from '../shared/states/StateRegion';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { computeMarginBreakdown, markupApplies, startPrice, formatMarginSummary, feedCurrencyCode, marginGuard } from './marginMath';
import CatalogEnrichButton from '../catalog/CatalogEnrichButton';
import { readJsonBody } from '@/lib/readJsonBody';

const MASKED = '********';
const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

interface IntegrationStatus {
  configured: boolean;
  enabled: boolean;
  environment?: 'sandbox' | 'production';
  region?: string;
  baseUrl?: string;
  authType?: 'api_key' | 'bearer' | 'basic';
  credentials?: { apiKey?: string; apiSecret?: string };
  settings?: {
    accountId?: string;
    testPath?: string;
    searchPath?: string;
    searchMethod?: 'GET' | 'POST';
    detailsPath?: string;
    availabilityPath?: string;
  };
  lastTestStatus?: string | null;
  lastTestAt?: string | null;
  lastTestError?: string | null;
}

interface ConfigForm {
  enabled: boolean;
  environment: 'sandbox' | 'production';
  region: string;
  baseUrl: string;
  authType: 'api_key' | 'bearer' | 'basic';
  apiKey: string;
  apiSecret: string;
  accountId: string;
  testPath: string;
  searchPath: string;
  searchMethod: 'GET' | 'POST';
}

interface TdSynnexProduct {
  source: 'td_synnex_digital_bridge';
  sourceProductId: string;
  sku: string | null;
  manufacturerPartNumber: string | null;
  vendor: string | null;
  name: string;
  description: string | null;
  cost: string | null;
  currency: string | null;
  availability: number | null;
  warehouses: Array<Record<string, unknown>>;
  raw: Record<string, unknown>;
  lastRefreshedAt: string;
}

interface ImportForm {
  name: string;
  sku: string;
  description: string;
  unitPrice: string;
  costBasis: string;
  markupPercent: string;
  /** What the user chose; null = the partner setting for hardware applies. */
  taxable: boolean | null;
}

const EMPTY_CONFIG: ConfigForm = {
  enabled: false,
  environment: 'sandbox',
  region: 'US',
  baseUrl: '',
  authType: 'api_key',
  apiKey: '',
  apiSecret: '',
  accountId: '',
  testPath: '',
  searchPath: '',
  searchMethod: 'GET',
};

function configFromStatus(status: IntegrationStatus | null): ConfigForm {
  if (!status?.configured && !status?.baseUrl) return EMPTY_CONFIG;
  return {
    enabled: status.enabled,
    environment: status.environment ?? 'sandbox',
    region: status.region ?? 'US',
    baseUrl: status.baseUrl ?? '',
    authType: status.authType ?? 'api_key',
    apiKey: status.credentials?.apiKey ?? '',
    apiSecret: status.credentials?.apiSecret ?? '',
    accountId: status.settings?.accountId ?? '',
    testPath: status.settings?.testPath ?? '',
    searchPath: status.settings?.searchPath ?? '',
    searchMethod: status.settings?.searchMethod ?? 'GET',
  };
}

function productImportDefaults(
  product: TdSynnexProduct,
  defaultMarkupPct: number | null,
  currency: string,
): ImportForm {
  const cost = product.cost ?? '';
  // A cost in another currency than the partner's gives no start price.
  const comparable = marginGuard(product.currency, currency);
  return {
    name: product.name,
    sku: product.sku ?? product.manufacturerPartNumber ?? '',
    description: product.description ?? '',
    // This feed has no list price: without a markup the cost is the start price.
    unitPrice: comparable ? startPrice(cost, null, defaultMarkupPct, currency) : '',
    costBasis: cost,
    markupPercent: comparable && markupApplies(cost, defaultMarkupPct) ? String(defaultMarkupPct) : '',
    taxable: null,
  };
}

function toMoney(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Number(parsed.toFixed(2)) : null;
}

export default function TdSynnexCatalogPanel({ onImported }: { onImported?: () => void }) {
  const { t } = useTranslation('settings');
  // The callbacks below word their toasts in the language of the moment without being made anew with it.
  const stableT = useStableT(t);
  const mayConnect = useMayChange('catalog', 'write', { partnerWide: true });
  const mayImport = useMayChange('catalog', 'write');
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [config, setConfig] = useState<ConfigForm>(EMPTY_CONFIG);
  const [loading, setLoading] = useState(true);
  // Set while the stored settings were not read: no form then, only Retry.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  // Only the newest search may answer.
  const searchSeq = useRef(0);
  const [products, setProducts] = useState<TdSynnexProduct[]>([]);
  const [draftProduct, setDraftProduct] = useState<TdSynnexProduct | null>(null);
  const [importForm, setImportForm] = useState<ImportForm | null>(null);
  const [importing, setImporting] = useState(false);
  // Partner-level default markup % used to pre-fill the sell price.
  const [defaultMarkupPct, setDefaultMarkupPct] = useState<number | null>(null);
  // Partner billing currency (`partners.currency_code`) — gates the margin
  // preview: cost in another currency is never compared against the sell
  // price (no conversion). No 'USD' fallback; null = unknown → no preview.
  const [partnerCurrency, setPartnerCurrency] = useState<string | null>(null);
  // Partner policy: do newly imported (hardware) items default to taxable?
  // null = not read, and then the server decides.
  const [autoTaxHardware, setAutoTaxHardware] = useState<boolean | null>(null);
  const endpointReady = config.searchPath.trim().length > 0;

  // `quiet` refreshes only the status beside a form that is already filled: it
  // keeps unsaved edits, and a failure leaves what was read before.
  const loadStatus = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const res = await fetchWithAuth('/catalog/distributors/td-synnex/status');
      if (res.status === 401) {
        UNAUTHORIZED();
        return;
      }
      if (!res.ok) {
        const errBody = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(errBody?.error ?? '');
      }
      const body = (await res.json()) as { data?: IntegrationStatus } | null;
      if (!body?.data) throw new Error('');
      setStatus(body.data);
      if (!quiet) setConfig(configFromStatus(body.data));
      setLoadError(null);
    } catch (err) {
      console.error('[td-synnex] status load failed', err);
      // The server's own reason, or nothing: the title already says what failed.
      const message = err instanceof Error ? err.message : '';
      if (quiet) showToast({ message: message || stableT('tdSynnexCatalogPanel.tDSYNNEXSettingsFailedToLoad'), type: 'error' });
      else setLoadError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  // Load the partner default markup once so imports can pre-fill the sell price.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth('/orgs/partners/me');
        if (!res.ok) return;
        const p = (await res.json()) as { defaultMarkupPercent?: string | number | null; autoTaxHardware?: boolean; currencyCode?: unknown };
        if (cancelled) return;
        if (p.defaultMarkupPercent != null) {
          const pct = Number(p.defaultMarkupPercent);
          if (Number.isFinite(pct)) setDefaultMarkupPct(pct);
        }
        if (typeof p.autoTaxHardware === 'boolean') setAutoTaxHardware(p.autoTaxHardware);
        setPartnerCurrency(feedCurrencyCode(typeof p.currencyCode === 'string' ? p.currencyCode : null));
      } catch {
        // Non-fatal: import just falls back to cost == price.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const connectionLabel = useMemo(() => {
    if (status?.lastTestStatus === 'success') return t('tdSynnexCatalogPanel.lastTestSucceeded');
    if (status?.lastTestStatus === 'failed') return status.lastTestError ?? t('tdSynnexCatalogPanel.lastTestFailed');
    if (status?.configured) return t('tdSynnexCatalogPanel.configured');
    return t('tdSynnexCatalogPanel.notConfigured');
  }, [status, t]);

  const saveConfig = useCallback(async () => {
    setSaving(true);
    try {
      const result = await runAction<{ data: IntegrationStatus }>({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex/config', {
          method: 'PUT',
          body: JSON.stringify({
            enabled: config.enabled,
            environment: config.environment,
            region: config.region.trim(),
            baseUrl: config.baseUrl.trim(),
            authType: config.authType,
            credentials: {
              apiKey: config.apiKey.trim(),
              apiSecret: config.apiSecret.trim(),
            },
            settings: {
              accountId: config.accountId.trim() || undefined,
              testPath: config.testPath.trim() || undefined,
              searchPath: config.searchPath.trim() || undefined,
              searchMethod: config.searchMethod,
            },
          }),
        }),
        errorFallback: stableT('tdSynnexCatalogPanel.tDSYNNEXSettingsFailedToSave'),
        successMessage: stableT('tdSynnexCatalogPanel.tDSYNNEXSettingsSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setStatus(result.data);
      setConfig(configFromStatus(result.data));
    } catch (err) {
      handleActionError(err, stableT('tdSynnexCatalogPanel.tDSYNNEXSettingsFailedToSave'));
    } finally {
      setSaving(false);
    }
  }, [config]);

  const testConnection = useCallback(async () => {
    setTesting(true);
    try {
      const result = await runAction<{ data: IntegrationStatus }>({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex/test', { method: 'POST' }),
        errorFallback: stableT('tdSynnexCatalogPanel.tDSYNNEXConnectionTestFailed'),
        successMessage: stableT('tdSynnexCatalogPanel.tDSYNNEXConnectionTestSucceeded'),
        onUnauthorized: UNAUTHORIZED,
      });
      setStatus(result.data);
      setConfig(configFromStatus(result.data));
    } catch (err) {
      handleActionError(err, stableT('tdSynnexCatalogPanel.tDSYNNEXConnectionTestFailed'));
      void loadStatus(true);
    } finally {
      setTesting(false);
    }
  }, [loadStatus]);

  const searchProducts = useCallback(async () => {
    if (!query.trim()) return;
    const seq = ++searchSeq.current;
    setSearching(true);
    setProducts([]);
    try {
      const res = await fetchWithAuth(`/catalog/distributors/td-synnex/search?q=${encodeURIComponent(query.trim())}&limit=20`);
      if (res.status === 401) {
        UNAUTHORIZED();
        return;
      }
      const body: { data?: TdSynnexProduct[]; error?: string } | null = res.ok
        ? await readJsonBody<{ data?: TdSynnexProduct[]; error?: string }>(res)
        : await res.json().catch(() => null);
      // Honor the runAction failure contract: a non-2xx status OR an HTTP-200
      // { success:false } body both count as failures (CLAUDE.md no-silent-mutations).
      if (isApiFailure(body, res.status)) {
        throw new Error(extractApiError(body, stableT('tdSynnexCatalogPanel.tDSYNNEXSearchFailed')));
      }
      if (seq !== searchSeq.current) return;
      setProducts(body?.data ?? []);
    } catch (err) {
      if (seq !== searchSeq.current) return;
      showToast({ message: err instanceof Error ? err.message : stableT('tdSynnexCatalogPanel.tDSYNNEXSearchFailed'), type: 'error' });
    } finally {
      if (seq === searchSeq.current) setSearching(false);
    }
  }, [query]);

  const openImport = (product: TdSynnexProduct) => {
    setDraftProduct(product);
    setImportForm(productImportDefaults(product, defaultMarkupPct, partnerCurrency ?? ''));
  };

  // Distributor imports are hardware: the partner setting applies until the user chooses.
  const taxable = importForm?.taxable ?? autoTaxHardware;

  const importProduct = useCallback(async () => {
    if (!draftProduct || !importForm) return;
    const unitPrice = toMoney(importForm.unitPrice);
    if (unitPrice === null) {
      showToast({ message: stableT('tdSynnexCatalogPanel.enterAValidSellPrice'), type: 'error' });
      return;
    }
    setImporting(true);
    try {
      await runAction({
        request: () => fetchWithAuth('/catalog/distributors/td-synnex/import', {
          method: 'POST',
          body: JSON.stringify({
            // Feed currency is sent as trimmed uppercase ISO, or an explicit
            // null — never coerced to USD. The API derives cost_currency from it.
            product: { ...draftProduct, currency: feedCurrencyCode(draftProduct.currency) },
            item: {
              name: importForm.name.trim(),
              sku: importForm.sku.trim() || null,
              description: importForm.description.trim() || null,
              unitPrice,
              costBasis: toMoney(importForm.costBasis),
              markupPercent: toMoney(importForm.markupPercent),
              ...(taxable === null ? {} : { taxable }),
            },
          }),
        }),
        errorFallback: stableT('tdSynnexCatalogPanel.tDSYNNEXItemImportFailed'),
        successMessage: stableT('tdSynnexCatalogPanel.imported', { name: importForm.name.trim() }),
        onUnauthorized: UNAUTHORIZED,
      });
      setDraftProduct(null);
      setImportForm(null);
      if (onImported) onImported();
    } catch (err) {
      handleActionError(err, stableT('tdSynnexCatalogPanel.tDSYNNEXItemImportFailed'));
    } finally {
      setImporting(false);
    }
  }, [draftProduct, importForm, taxable, onImported]);

  if (loading || loadError !== null) {
    return (
      <StateRegion key="region" label={t('tdSynnexCatalogPanel.tDSYNNEX')}>
        {loading ? (
          <p className="text-sm text-muted-foreground" data-testid="td-synnex-loading" data-state-loading="">{t('tdSynnexCatalogPanel.loadingTDSYNNEX')}</p>
        ) : (
          <ErrorState
            title={t('tdSynnexCatalogPanel.tDSYNNEXSettingsFailedToLoad')}
            message={loadError || undefined}
            onRetry={() => void loadStatus()}
            testId="td-synnex-load-error"
          />
        )}
      </StateRegion>
    );
  }

  return (
    <StateRegion key="region" label={t('tdSynnexCatalogPanel.tDSYNNEX')}>
    <section className="space-y-4 border-t pt-6" data-testid="td-synnex-panel">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Plug className="h-4 w-4" aria-hidden="true" />
            {t('tdSynnexCatalogPanel.tDSYNNEX')}</h2>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            {t('tdSynnexCatalogPanel.connectDigitalBridgeToSearchRealTimeDistributorCatalogDa')}</p>
        </div>
        <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="td-synnex-status-label">
          {status?.lastTestStatus === 'success' && <CheckCircle2 className="h-4 w-4 text-green-600" aria-hidden="true" />}
          {connectionLabel}
        </div>
      </div>

      <PermissionFieldset allowed={mayConnect} className="space-y-4">
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.baseURL')}<input
            value={config.baseUrl}
            onChange={(e) => setConfig((f) => ({ ...f, baseUrl: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            placeholder={t('tdSynnexCatalogPanel.https')}
            data-testid="td-synnex-base-url"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.region')}<input
            value={config.region}
            onChange={(e) => setConfig((f) => ({ ...f, region: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-region"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.environment')}<select
            value={config.environment}
            onChange={(e) => setConfig((f) => ({ ...f, environment: e.target.value as ConfigForm['environment'] }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-environment"
          >
            <option value="sandbox">{t('tdSynnexCatalogPanel.sandbox')}</option>
            <option value="production">{t('tdSynnexCatalogPanel.production')}</option>
          </select>
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.authType')}<select
            value={config.authType}
            onChange={(e) => setConfig((f) => ({ ...f, authType: e.target.value as ConfigForm['authType'] }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-auth-type"
          >
            <option value="api_key">{t('tdSynnexCatalogPanel.aPIKeyHeaders')}</option>
            <option value="bearer">{t('tdSynnexCatalogPanel.bearerToken')}</option>
            <option value="basic">{t('tdSynnexCatalogPanel.basicAuth')}</option>
          </select>
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.aPIKey')}<input
            value={config.apiKey}
            onChange={(e) => setConfig((f) => ({ ...f, apiKey: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            placeholder={MASKED}
            data-testid="td-synnex-api-key"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.aPISecret')}<input
            value={config.apiSecret}
            onChange={(e) => setConfig((f) => ({ ...f, apiSecret: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            placeholder={MASKED}
            type="password"
            data-testid="td-synnex-api-secret"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.accountID')}<input
            value={config.accountId}
            onChange={(e) => setConfig((f) => ({ ...f, accountId: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-account-id"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.testPath')}<input
            value={config.testPath}
            onChange={(e) => setConfig((f) => ({ ...f, testPath: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            placeholder="/..."
            data-testid="td-synnex-test-path"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.searchPath')}<input
            value={config.searchPath}
            onChange={(e) => setConfig((f) => ({ ...f, searchPath: e.target.value }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            placeholder="/..."
            data-testid="td-synnex-search-path"
          />
        </label>
        <label className="text-xs font-medium">
          {t('tdSynnexCatalogPanel.searchMethod')}<select
            value={config.searchMethod}
            onChange={(e) => setConfig((f) => ({ ...f, searchMethod: e.target.value as ConfigForm['searchMethod'] }))}
            className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
            data-testid="td-synnex-search-method"
          >
            <option value="GET">{t('tdSynnexCatalogPanel.gET')}</option>
            <option value="POST">{t('tdSynnexCatalogPanel.pOST')}</option>
          </select>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={(e) => setConfig((f) => ({ ...f, enabled: e.target.checked }))}
            data-testid="td-synnex-enabled"
          />
          {t('tdSynnexCatalogPanel.enabled')}</label>
        <button
          type="button"
          onClick={() => void saveConfig()}
          disabled={saving || !config.baseUrl.trim()}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          data-testid="td-synnex-save"
        >
          {saving ? t('tdSynnexCatalogPanel.saving') : t('tdSynnexCatalogPanel.saveSettings')}
        </button>
        <button
          type="button"
          onClick={() => void testConnection()}
          disabled={testing || !config.enabled || !config.testPath.trim()}
          className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
          data-testid="td-synnex-test"
        >
          {testing ? t('tdSynnexCatalogPanel.testing') : t('tdSynnexCatalogPanel.testConnection')}
        </button>
      </div>
      </PermissionFieldset>

      <div className="space-y-3 border-t pt-4">
        <div className="flex flex-col gap-2 sm:flex-row">
          {/* Typing sends nothing; Enter and the button do. */}
          <div
            className="flex min-h-10 min-w-0 flex-1 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring [&>div]:w-full [&>div]:max-w-none sm:min-h-9"
            onKeyDown={(e) => {
              if (e.key === 'Enter') void searchProducts();
            }}
          >
            <SearchBox value={query} onChange={setQuery} scope={t('tdSynnexCatalogPanel.searchBySKUManufacturerPartNumberOrProductName')} wait={false} testId="td-synnex-search-query" />
          </div>
          <button
            type="button"
            onClick={() => void searchProducts()}
            disabled={searching || !query.trim() || !status?.enabled || !endpointReady}
            className="rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50"
            data-testid="td-synnex-search"
          >
            {searching ? t('tdSynnexCatalogPanel.searching') : t('tdSynnexCatalogPanel.searchProducts')}
          </button>
        </div>

        {products.length > 0 && (
          <table className="min-w-full divide-y text-sm" data-testid="td-synnex-results">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="px-3 py-2 font-medium">{t('tdSynnexCatalogPanel.product')}</th>
                <th className="px-3 py-2 font-medium">{t('tdSynnexCatalogPanel.sKU')}</th>
                <th className="px-3 py-2 font-medium">{t('tdSynnexCatalogPanel.cost')}</th>
                <th className="px-3 py-2 font-medium">{t('tdSynnexCatalogPanel.available')}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y">
              {products.map((product) => (
                <tr key={product.sourceProductId} data-testid={`td-synnex-result-${product.sourceProductId}`}>
                  <td className="px-3 py-2">
                    <div className="font-medium">{product.name}</div>
                    <div className="text-xs text-muted-foreground">{product.vendor ?? t('tdSynnexCatalogPanel.unknownVendor')}</div>
                  </td>
                  <td className="px-3 py-2">{product.sku ?? product.manufacturerPartNumber ?? t('tdSynnexCatalogPanel.nA')}</td>
                  <td className="px-3 py-2">{product.cost ? `${product.currency ?? t('tdSynnexCatalogPanel.uSD')} ${product.cost}` : t('tdSynnexCatalogPanel.nA')}</td>
                  <td className="px-3 py-2">{product.availability ?? t('tdSynnexCatalogPanel.nA')}</td>
                  <td className="px-3 py-2 text-right">
                    {mayImport && <button
                      type="button"
                      onClick={() => openImport(product)}
                      className="text-sm text-primary hover:underline"
                      data-testid={`td-synnex-import-open-${product.sourceProductId}`}
                    >
                      {t('tdSynnexCatalogPanel.import')}</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {draftProduct && importForm && (
          <div className="space-y-3 rounded-md border bg-muted/30 p-4" data-testid="td-synnex-import-editor">
            <div>
              <h3 className="text-sm font-semibold">{t('tdSynnexCatalogPanel.importProduct')}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{draftProduct.name}</p>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-xs font-medium">
                {t('tdSynnexCatalogPanel.name')}<input value={importForm.name} onChange={(e) => setImportForm((f) => f && ({ ...f, name: e.target.value }))} className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" data-testid="td-synnex-import-name" />
              </label>
              <label className="text-xs font-medium">
                {t('tdSynnexCatalogPanel.sKU')}<input value={importForm.sku} onChange={(e) => setImportForm((f) => f && ({ ...f, sku: e.target.value }))} className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" data-testid="td-synnex-import-sku" />
              </label>
              <label className="text-xs font-medium">
                {t('tdSynnexCatalogPanel.sellPrice')}<input value={importForm.unitPrice} onChange={(e) => setImportForm((f) => f && ({ ...f, unitPrice: e.target.value }))} inputMode="decimal" className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" data-testid="td-synnex-import-price" />
              </label>
              <label className="text-xs font-medium">
                {t('tdSynnexCatalogPanel.costBasis')}<input value={importForm.costBasis} onChange={(e) => setImportForm((f) => f && ({ ...f, costBasis: e.target.value }))} inputMode="decimal" className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" data-testid="td-synnex-import-cost" />
              </label>
              <label className="text-xs font-medium">
                {t('tdSynnexCatalogPanel.markupPercent')}<input value={importForm.markupPercent} onChange={(e) => setImportForm((f) => f && ({ ...f, markupPercent: e.target.value }))} inputMode="decimal" className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" data-testid="td-synnex-import-markup" />
              </label>
              <label className="flex items-end gap-2 text-sm">
                <input type="checkbox" ref={(el) => { if (el) el.indeterminate = taxable === null; }} checked={taxable ?? false} onChange={(e) => setImportForm((f) => f && ({ ...f, taxable: e.target.checked }))} data-testid="td-synnex-import-taxable" />
                {t('tdSynnexCatalogPanel.taxable')}</label>
              <div className="md:col-span-2" data-testid="td-synnex-import-enrich">
                <p className="text-xs font-medium">{t('tdSynnexCatalogPanel.cleanUpNameAmpDescriptionWithAI')}</p>
                <p className="mb-2 mt-0.5 text-xs text-muted-foreground">
                  {t('tdSynnexCatalogPanel.searchTheWebByProductNameOrSKUToRewriteTheRawDistributor')}</p>
                <CatalogEnrichButton
                  hint="hardware"
                  idSuffix="td-synnex-import"
                  onApply={(result) => setImportForm((f) => f && ({
                    ...f,
                    name: result.draft.name || f.name,
                    description: result.draft.description ?? f.description,
                  }))}
                />
              </div>
              <label className="text-xs font-medium md:col-span-2">
                {t('tdSynnexCatalogPanel.description')}<textarea value={importForm.description} onChange={(e) => setImportForm((f) => f && ({ ...f, description: e.target.value }))} className="mt-1 min-h-20 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm" data-testid="td-synnex-import-description" />
              </label>
            </div>
            {(() => {
              if (partnerCurrency === null || toMoney(importForm.costBasis) === null) return null;
              // Also while the price is blank: it says why nothing was filled in.
              if (!marginGuard(draftProduct.currency, partnerCurrency)) {
                return (
                  <p className="text-xs font-medium text-muted-foreground" data-testid="td-synnex-import-margin-unavailable">
                    {t('tdSynnexCatalogPanel.marginUnavailableCostIn', { currency: feedCurrencyCode(draftProduct.currency) })}
                  </p>
                );
              }
              const breakdown = computeMarginBreakdown(toMoney(importForm.costBasis), toMoney(importForm.unitPrice));
              if (!breakdown) return null;
              const negative = breakdown.profit < 0;
              return (
                <p
                  className={`text-xs font-medium ${negative ? 'text-red-600' : 'text-muted-foreground'}`}
                  data-testid="td-synnex-import-margin"
                >
                  {negative
                    ? t('tdSynnexCatalogPanel.belowCost', { summary: formatMarginSummary(breakdown, partnerCurrency) })
                    : formatMarginSummary(breakdown, partnerCurrency)}
                </p>
              );
            })()}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void importProduct()}
                disabled={importing || !importForm.name.trim() || toMoney(importForm.unitPrice) === null}
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
                data-testid="td-synnex-import-save"
              >
                {importing ? t('tdSynnexCatalogPanel.importing') : t('tdSynnexCatalogPanel.importItem')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraftProduct(null);
                  setImportForm(null);
                }}
                className="rounded-md border px-3 py-1.5 text-sm font-medium"
                data-testid="td-synnex-import-cancel"
              >
                {t('tdSynnexCatalogPanel.cancel')}</button>
            </div>
          </div>
        )}
      </div>
    </section>
    </StateRegion>
  );
}
