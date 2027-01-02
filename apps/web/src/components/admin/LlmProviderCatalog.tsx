import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Cpu,
  RefreshCw,
  Plus,
  ChevronDown,
  ChevronRight,
  ShieldCheck,
  ShieldQuestion,
  Lock,
  Loader2,
  Play,
} from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import { ErrorState, MissingValue, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import { CHIP_TONE } from '../shared/chipTones';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { RecordFacts } from '../shared/record/RecordFacts';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { DialogError, useDialogAction, type DialogActionOptions } from './useDialogAction';
// Initializes the shared i18next singleton — see ThirdPartyCatalog.tsx for why
// this import must run before any island renders translated text.
import '../../lib/i18n';

type CatalogStatus = 'draft' | 'listed' | 'delisted';
type AuthMode = 'x-api-key' | 'bearer';

interface ModelMapEntry {
  providerModel: string;
  inputCentsPerM: number;
  outputCentsPerM: number;
  cacheReadCentsPerM: number;
  cacheWriteCentsPerM: number;
}
type ModelMap = Record<string, ModelMapEntry>;

interface VerificationSummary {
  modelId: string;
  harnessVersion: string;
  passed: boolean;
  verifiedAt: string;
}

interface CatalogRevision {
  revisionId: string;
  revision: number;
  baseUrl: string;
  authMode: AuthMode;
  modelMap: ModelMap;
  dataNote: string | null;
  createdAt: string;
  verifiedModels: string[];
  verifications: VerificationSummary[];
}

interface CatalogEntry {
  entryId: string;
  slug: string;
  name: string;
  status: CatalogStatus;
  activeRevisionId: string | null;
  notes: string | null;
  createdAt: string;
  revisions: CatalogRevision[];
}

const statusStyles: Record<CatalogStatus, string> = {
  draft: 'bg-muted text-foreground',
  listed: CHIP_TONE.success,
  delisted: CHIP_TONE.danger,
};

const PRICE_FIELDS = [
  { key: 'inputCentsPerM', testId: 'input', label: 'inputPrice' },
  { key: 'outputCentsPerM', testId: 'output', label: 'outputPrice' },
  { key: 'cacheReadCentsPerM', testId: 'cacheread', label: 'cacheReadPrice' },
  { key: 'cacheWriteCentsPerM', testId: 'cachewrite', label: 'cacheWritePrice' },
] as const;

/** A whole number of cents, 0 included; null for an empty or any other value. The API takes nothing else. */
function parsePrice(text: string): number | null {
  const value = text.trim() === '' ? NaN : Number(text);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

type ModelMapDraftRow = {
  included: boolean;
  providerModel: string;
  inputCentsPerM: string;
  outputCentsPerM: string;
  cacheReadCentsPerM: string;
  cacheWriteCentsPerM: string;
};

/**
 * The activation/listing gate, evaluated client-side purely to keep a control
 * from offering an action the API will reject.
 *
 * An empty map is NOT verified: the API's `assertAllModelsVerified` asks "is
 * every mapped model verified?", which an empty map answers vacuously — the
 * same trap the server-side `assertOfferableModelMap` closes.
 */
function isFullyVerified(revision: CatalogRevision): boolean {
  const modelIds = Object.keys(revision.modelMap);
  return modelIds.length > 0
    && modelIds.every((modelId) => revision.verifiedModels.includes(modelId));
}

/**
 * The entry's active revision, or undefined when there is none (or the pointer
 * is orphaned — which the API also treats as unlistable, with a 409).
 */
function activeRevisionOf(entry: CatalogEntry): CatalogRevision | undefined {
  if (!entry.activeRevisionId) return undefined;
  return entry.revisions.find((revision) => revision.revisionId === entry.activeRevisionId);
}

function emptyModelMapDraft(modelIds: readonly string[]): Record<string, ModelMapDraftRow> {
  return Object.fromEntries(
    modelIds.map((modelId) => [
      modelId,
      {
        included: false,
        providerModel: '',
        // Empty, not 0: a price of 0 makes every call free of cost, so it has to be typed.
        inputCentsPerM: '',
        outputCentsPerM: '',
        cacheReadCentsPerM: '',
        cacheWriteCentsPerM: '',
      },
    ]),
  );
}

interface VerifyOutcome {
  passed: boolean;
  steps: Array<{ name: string; ok: boolean; detail?: string }>;
}

/** Both regions stay mounted while the window is open, so a screen reader reads the result that appears in one of them. */
function VerificationResult({ result }: { result: VerifyOutcome | null }) {
  const { t } = useTranslation('admin');
  const word = (ok: boolean) => (ok ? t('admin.llmProviderCatalog.verifyForm.passed') : t('admin.llmProviderCatalog.verifyForm.failed'));
  const content = result && (
    <div className="space-y-3">
      <div
        data-testid="llm-catalog-verify-result"
        className={`border text-sm px-3 py-2 rounded ${result.passed ? CHIP_TONE.success : CHIP_TONE.danger}`}
      >
        {word(result.passed)}
      </div>
      {result.steps.length > 0 && (
        <ul data-testid="llm-catalog-verify-steps" className="border rounded divide-y">
          {result.steps.map((step, index) => (
            <li
              key={`${index}-${step.name}`}
              data-testid={`llm-catalog-verify-step-${index}`}
              className="px-3 py-2 flex items-start gap-2 text-sm"
            >
              <span
                aria-hidden="true"
                className={`shrink-0 font-mono ${step.ok ? 'text-green-600' : 'text-red-600'}`}
              >
                {step.ok ? '✓' : '✗'}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block"><span className="font-medium">{step.name}</span>: {word(step.ok)}</span>
                {step.detail && (
                  <span className="block text-xs font-mono text-muted-foreground break-words">{step.detail}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  return (
    <div>
      <div role="status">{result?.passed && content}</div>
      <div role="alert">{result && !result.passed && content}</div>
    </div>
  );
}

export default function LlmProviderCatalog() {
  const { t } = useTranslation('admin');
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  /** False until a read of the catalog succeeds. */
  const [entriesRead, setEntriesRead] = useState(false);
  const [loading, setLoading] = useState(true);
  const [requiresPlatformAdmin, setRequiresPlatformAdmin] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [modelsError, setModelsError] = useState<LoadError | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [showEntryForm, setShowEntryForm] = useState(false);
  const [entrySlug, setEntrySlug] = useState('');
  const [entryName, setEntryName] = useState('');
  const [entryNotes, setEntryNotes] = useState('');
  const [savingEntry, setSavingEntry] = useState(false);

  /** The provider the form was opened for: reading the list again does not take the form away. */
  const [revisionFormEntry, setRevisionFormEntry] = useState<Pick<CatalogEntry, 'entryId' | 'name'> | null>(null);
  const [revisionBaseUrl, setRevisionBaseUrl] = useState('');
  const [revisionAuthMode, setRevisionAuthMode] = useState<AuthMode>('x-api-key');
  const [revisionDataNote, setRevisionDataNote] = useState('');
  const [mappableModelIds, setMappableModelIds] = useState<string[]>([]);
  const [modelMapDraft, setModelMapDraft] = useState<Record<string, ModelMapDraftRow>>({});
  const { busy: savingRevision, error: revisionError, run: runRevision, clearError: clearRevisionError } = useDialogAction();
  const [revisionFormError, setRevisionFormError] = useState<string>();
  const [pricesChecked, setPricesChecked] = useState(false);
  const revisionFormRef = useRef<HTMLDivElement>(null);

  const [verifyTarget, setVerifyTarget] = useState<{
    entryName: string;
    revision: Pick<CatalogRevision, 'revisionId' | 'revision' | 'baseUrl'>;
    modelId: string;
  } | null>(null);
  const [verifyApiKey, setVerifyApiKey] = useState('');
  const { busy: verifyRunning, error: verifyError, run: runVerify, clearError: clearVerifyError } = useDialogAction();
  const [verifyResult, setVerifyResult] = useState<VerifyOutcome | null>(null);

  const [activatingRevisionId, setActivatingRevisionId] = useState<string | null>(null);
  const [statusChangingEntryId, setStatusChangingEntryId] = useState<string | null>(null);
  /** The provider the open question is about. */
  const [delisting, setDelisting] = useState<CatalogEntry | null>(null);
  const { busy: delistBusy, error: delistError, run: runDelist, clearError: clearDelistError } = useDialogAction();
  const rootRef = useRef<HTMLDivElement>(null);
  // The list is taken away while it is read again, and the button with it.
  const keepFocus = useFocusAfterAction(rootRef);

  // Mappable logical ids come from the platform model registry (W01 #7599,
  // spec §6/§11): any model it holds that is not retired. The API checks
  // the same rule on save.
  const latestModelsRead = useRef(0);
  const fetchMappableModels = useCallback(async () => {
    const read = ++latestModelsRead.current;
    const isLatest = () => read === latestModelsRead.current;
    setModelsError(null);
    try {
      const response = await fetchWithAuth('/admin/ai-models');
      if (!response.ok) {
        const failure = loadErrorFromStatus(response.status, await response.json().catch(() => null));
        if (isLatest()) setModelsError(failure);
        return;
      }
      const data = (await response.json()) as { models?: Array<{ modelId: string; lifecycle: string }> };
      if (!isLatest()) return;
      if (!Array.isArray(data.models)) throw new Error('The answer has no list of models');
      setMappableModelIds(
        data.models
          .filter((model) => model.lifecycle !== 'retired')
          .map((model) => model.modelId)
          .sort(),
      );
    } catch (err) {
      if (isLatest()) setModelsError(loadErrorFromThrown(err));
    }
  }, []);

  const latestRead = useRef(0);
  const fetchCatalog = useCallback(async () => {
    const read = ++latestRead.current;
    const isLatest = () => read === latestRead.current;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchWithAuth('/admin/llm-provider-catalog');
      if (!isLatest()) return;
      if (!response.ok) {
        if (response.status === 403) {
          setRequiresPlatformAdmin(true);
          setEntries([]);
          setEntriesRead(false);
          return;
        }
        const failure = loadErrorFromStatus(response.status, await response.json().catch(() => null));
        if (isLatest()) setLoadError(failure);
        return;
      }
      const data = await response.json();
      if (!isLatest()) return;
      setRequiresPlatformAdmin(false);
      if (!Array.isArray(data)) throw new Error('The catalog answer is not a list');
      setEntries(data);
      setEntriesRead(true);
      await fetchMappableModels();
    } catch (err) {
      if (isLatest()) setLoadError(loadErrorFromThrown(err));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [fetchMappableModels]);

  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);

  const resetEntryForm = () => {
    setShowEntryForm(false);
    setEntrySlug('');
    setEntryName('');
    setEntryNotes('');
  };

  const handleCreateEntry = async () => {
    if (!entrySlug.trim() || !entryName.trim() || savingEntry) return;
    setSavingEntry(true);
    try {
      await runAction({
        request: () => fetchWithAuth('/admin/llm-provider-catalog', {
          method: 'POST',
          body: JSON.stringify({
            slug: entrySlug.trim(),
            name: entryName.trim(),
            notes: entryNotes.trim() ? entryNotes.trim() : undefined,
          }),
        }),
        successMessage: t('admin.llmProviderCatalog.notice.entryCreated', { name: entryName.trim() }),
        errorFallback: t('admin.llmProviderCatalog.errors.createEntry'),
      });
      resetEntryForm();
      await fetchCatalog();
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('admin.llmProviderCatalog.errors.createEntry') });
      }
    } finally {
      setSavingEntry(false);
    }
  };

  const openRevisionForm = ({ entryId, name }: CatalogEntry) => {
    keepFocus();
    setRevisionFormEntry({ entryId, name });
    setRevisionBaseUrl('');
    setRevisionAuthMode('x-api-key');
    setRevisionDataNote('');
    setModelMapDraft(emptyModelMapDraft(mappableModelIds));
    setRevisionFormError(undefined);
    setPricesChecked(false);
  };

  const closeRevisionForm = () => {
    clearRevisionError();
    setRevisionFormEntry(null);
    setRevisionFormError(undefined);
  };
  const revisionGuard = useDiscardGuard({
    dirty: revisionFormEntry !== null && !requiresPlatformAdmin && (revisionBaseUrl !== '' || revisionDataNote !== '' || revisionAuthMode !== 'x-api-key'
      || Object.values(modelMapDraft).some((row) => row.included || row.providerModel !== '' || PRICE_FIELDS.some(({ key }) => row[key] !== ''))),
    busy: savingRevision,
    onClose: closeRevisionForm,
  });

  const updateModelMapRow = (modelId: string, patch: Partial<ModelMapDraftRow>) => {
    // The models can arrive after the form was opened, so the draft may not hold this one yet.
    setModelMapDraft((prev) => ({
      ...prev,
      [modelId]: { ...(prev[modelId] ?? emptyModelMapDraft([modelId])[modelId]!), ...patch },
    }));
  };

  const handleCreateRevision = async (entry: Pick<CatalogEntry, 'entryId' | 'name'>) => {
    if (savingRevision) return;
    setRevisionFormError(undefined);
    clearRevisionError();

    const modelMap: ModelMap = {};
    let priceMissing = false;
    for (const [modelId, row] of Object.entries(modelMapDraft)) {
      if (!row.included) continue;
      const [input, output, cacheRead, cacheWrite] = PRICE_FIELDS.map(({ key }) => parsePrice(row[key]));
      if (input == null || output == null || cacheRead == null || cacheWrite == null) {
        priceMissing = true;
        continue;
      }
      modelMap[modelId] = {
        providerModel: row.providerModel.trim(),
        inputCentsPerM: input,
        outputCentsPerM: output,
        cacheReadCentsPerM: cacheRead,
        cacheWriteCentsPerM: cacheWrite,
      };
    }
    setPricesChecked(priceMissing);
    if (priceMissing) {
      // After the render that marks the fields.
      setTimeout(() => revisionFormRef.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus(), 0);
      return;
    }
    if (Object.keys(modelMap).length === 0) {
      setRevisionFormError(t('admin.llmProviderCatalog.revisionForm.errors.noModelsMapped'));
      return;
    }

    const result = await runRevision(t('admin.llmProviderCatalog.errors.createRevision'), (options) => runAction({
      ...options,
      request: () => fetchWithAuth(`/admin/llm-provider-catalog/${entry.entryId}/revisions`, {
        method: 'POST',
        body: JSON.stringify({
          baseUrl: revisionBaseUrl.trim(),
          authMode: revisionAuthMode,
          modelMap,
          dataNote: revisionDataNote.trim() ? revisionDataNote.trim() : undefined,
        }),
      }),
      successMessage: t('admin.llmProviderCatalog.notice.revisionCreated', { name: entry.name }),
      errorFallback: t('admin.llmProviderCatalog.errors.createRevision'),
    }));
    if (!result.ok) return;
    closeRevisionForm();
    setExpandedId(entry.entryId);
    await fetchCatalog();
  };

  /** The name of a button for a screen reader: its word, then what it is about. */
  const named = (action: string, name: string) => t('settings:orgRecordControls.named', { action, name });
  /** With the number of the revision when another one of the provider has the same. */
  const inRevision = (entry: CatalogEntry, revision: CatalogRevision, name: string, hasIt: (other: CatalogRevision) => boolean) =>
    (entry.revisions.filter(hasIt).length > 1 ? `${name} (${t('admin.llmProviderCatalog.verifyForm.revision')} ${revision.revision})` : name);

  const handleActivate = async (entry: CatalogEntry, revision: CatalogRevision) => {
    if (activatingRevisionId) return;
    setActivatingRevisionId(revision.revisionId);
    try {
      await runAction({
        request: () => fetchWithAuth(`/admin/llm-provider-catalog/${entry.entryId}/activate`, {
          method: 'POST',
          body: JSON.stringify({ revisionId: revision.revisionId }),
        }),
        successMessage: t('admin.llmProviderCatalog.notice.activated'),
        errorFallback: t('admin.llmProviderCatalog.errors.activate'),
      });
      await fetchCatalog();
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('admin.llmProviderCatalog.errors.activate') });
      }
    } finally {
      setActivatingRevisionId(null);
    }
  };

  const sendStatus = (entry: CatalogEntry, status: CatalogStatus, options?: DialogActionOptions) => runAction({
    ...options,
    request: () => fetchWithAuth(`/admin/llm-provider-catalog/${entry.entryId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
    successMessage: t('admin.llmProviderCatalog.notice.statusUpdated', {
      status: t(/* i18n-dynamic */ `admin.llmProviderCatalog.status.${status}`),
    }),
    errorFallback: t('admin.llmProviderCatalog.errors.setStatus'),
  });

  const handleDelist = async (entry: CatalogEntry) => {
    const result = await runDelist(t('admin.llmProviderCatalog.errors.setStatus'), (options) => sendStatus(entry, 'delisted', options));
    if (!result.ok) return;
    setDelisting(null);
    await fetchCatalog();
  };

  const handleList = async (entry: CatalogEntry) => {
    if (statusChangingEntryId) return;
    setStatusChangingEntryId(entry.entryId);
    try {
      await sendStatus(entry, 'listed');
      await fetchCatalog();
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('admin.llmProviderCatalog.errors.setStatus') });
      }
    } finally {
      setStatusChangingEntryId(null);
    }
  };

  const openVerifyForm = (entry: CatalogEntry, revision: CatalogRevision, modelId: string) => {
    keepFocus();
    setVerifyTarget({ entryName: entry.name, revision, modelId });
    setVerifyApiKey('');
    setVerifyResult(null);
  };

  const closeVerifyForm = () => {
    clearVerifyError();
    setVerifyTarget(null);
    setVerifyApiKey('');
    setVerifyResult(null);
  };
  const verifyGuard = useDiscardGuard({ dirty: verifyApiKey !== '' && !requiresPlatformAdmin, busy: verifyRunning, onClose: closeVerifyForm });

  const handleRunVerification = async () => {
    if (!verifyTarget || !verifyApiKey.trim() || verifyRunning) return;
    setVerifyResult(null);
    const result = await runVerify(t('admin.llmProviderCatalog.errors.verify'), (options) => runAction<VerifyOutcome>({
      ...options,
      request: () => fetchWithAuth(`/admin/llm-provider-catalog/revisions/${verifyTarget.revision.revisionId}/verify`, {
        method: 'POST',
        body: JSON.stringify({ modelId: verifyTarget.modelId, apiKey: verifyApiKey.trim() }),
      }),
      errorFallback: t('admin.llmProviderCatalog.errors.verify'),
    }));
    if (!result.ok) return;
    setVerifyResult({ passed: result.data.passed, steps: result.data.steps });
    // Transient test key never persists beyond the request that used it.
    setVerifyApiKey('');
    await fetchCatalog();
  };

  if (requiresPlatformAdmin) {
    return (
      <div className="p-6">
        <h1 className="text-2xl font-semibold flex items-center gap-2 mb-6">
          <Cpu className="w-6 h-6" /> {t('admin.llmProviderCatalog.title')}
        </h1>
        <div
          data-testid="llm-catalog-requires-platform-admin"
          className="bg-blue-50 border border-blue-200 text-blue-900 px-6 py-8 rounded flex items-start gap-4"
        >
          <Lock className="w-6 h-6 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold mb-1">{t('admin.llmProviderCatalog.platformAdmin.title')}</div>
            <div className="text-sm">
              {t('admin.llmProviderCatalog.platformAdmin.prefix')}
              {' ('}
              {t('admin.llmProviderCatalog.platformAdmin.role')}
              {') '}
              {t('admin.llmProviderCatalog.platformAdmin.suffix')}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="p-6">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Cpu className="w-6 h-6" /> {t('admin.llmProviderCatalog.title')}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            {t('admin.llmProviderCatalog.description')}{' '}
            {t('admin.llmProviderCatalog.totalEntries')}{' '}
            <span data-testid="llm-catalog-total">
              {entriesRead ? entries.length : loadError && <MissingValue reason="unknown" />}
            </span>
          </p>
        </div>
        <div className="flex gap-2">
          <button
            data-testid="llm-catalog-refresh"
            onClick={fetchCatalog}
            className="px-3 py-2 text-sm border rounded hover:bg-muted/50 flex items-center gap-1"
          >
            <RefreshCw className="w-4 h-4" /> {t('admin.llmProviderCatalog.refresh')}
          </button>
          <button
            data-testid="llm-catalog-add-entry"
            onClick={() => setShowEntryForm(true)}
            className="px-3 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 flex items-center gap-1"
          >
            <Plus className="w-4 h-4" /> {t('admin.llmProviderCatalog.addEntry')}
          </button>
        </div>
      </div>

      {showEntryForm && (
        <div data-testid="llm-catalog-entry-form" className="border rounded p-4 mb-4 space-y-3 bg-muted/50">
          <h2 className="font-medium">{t('admin.llmProviderCatalog.entryForm.title')}</h2>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.entryForm.fields.slug')}</label>
              <input
                data-testid="llm-catalog-entry-slug"
                type="text"
                value={entrySlug}
                onChange={(e) => setEntrySlug(e.target.value)}
                placeholder={t('admin.llmProviderCatalog.entryForm.placeholders.slug')}
                className="w-full border rounded px-3 py-2 text-sm font-mono bg-background text-foreground dark:[color-scheme:dark]"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.entryForm.fields.name')}</label>
              <input
                data-testid="llm-catalog-entry-name"
                type="text"
                value={entryName}
                onChange={(e) => setEntryName(e.target.value)}
                placeholder={t('admin.llmProviderCatalog.entryForm.placeholders.name')}
                className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.entryForm.fields.notes')}</label>
            <textarea
              data-testid="llm-catalog-entry-notes"
              value={entryNotes}
              onChange={(e) => setEntryNotes(e.target.value)}
              placeholder={t('admin.llmProviderCatalog.entryForm.placeholders.notes')}
              rows={2}
              className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              data-testid="llm-catalog-entry-cancel"
              onClick={resetEntryForm}
              className="px-3 py-2 text-sm text-foreground hover:bg-muted rounded"
            >
              {t('admin.llmProviderCatalog.entryForm.cancel')}
            </button>
            <button
              data-testid="llm-catalog-entry-submit"
              onClick={handleCreateEntry}
              disabled={!entrySlug.trim() || !entryName.trim() || savingEntry}
              className="px-3 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 flex items-center gap-2"
            >
              {savingEntry && <Loader2 className="w-4 h-4 animate-spin" />}
              {t('admin.llmProviderCatalog.entryForm.submit')}
            </button>
          </div>
        </div>
      )}

      <StateRegion label={t('admin.llmProviderCatalog.title')} className="space-y-4">
      {!loading && loadError && (
        <ErrorState
          testId="llm-catalog-error"
          kind={loadError.kind === 'timeout' ? 'timeout' : 'error'}
          title={t('admin.llmProviderCatalog.errors.load')}
          message={loadError.message}
          onRetry={loadError.retryable ? () => void fetchCatalog() : undefined}
        />
      )}
      {!loading && modelsError && (
        <ErrorState
          testId="llm-catalog-models-error"
          kind={modelsError.kind === 'timeout' ? 'timeout' : 'error'}
          title={t('admin.llmProviderCatalog.errors.loadModels')}
          message={modelsError.message}
          onRetry={modelsError.retryable ? () => void fetchMappableModels() : undefined}
        />
      )}
      {loading || (!entriesRead && !loadError) ? (
        <div className="text-center py-12 text-muted-foreground">{t('admin.llmProviderCatalog.loading')}</div>
      ) : !entriesRead ? null : entries.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground" data-testid="llm-catalog-empty">
          {t('admin.llmProviderCatalog.empty')}
        </div>
      ) : (
        <div className="overflow-x-auto border rounded">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 border-b">
              <tr className="text-left">
                <th className="px-4 py-2 font-medium" />
                <th className="px-4 py-2 font-medium">{t('admin.llmProviderCatalog.table.slug')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.llmProviderCatalog.table.name')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.llmProviderCatalog.table.status')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.llmProviderCatalog.table.revisions')}</th>
                <th className="sticky right-0 bg-muted px-4 py-2 font-medium text-right">{t('admin.llmProviderCatalog.table.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const expanded = expandedId === entry.entryId;
                // Listing re-runs the verification gate server-side (409 on a
                // half-verified active revision), so the button must mirror the
                // Activate button's rule rather than only checking that SOME
                // revision is active.
                const activeRevision = activeRevisionOf(entry);
                const canList = activeRevision !== undefined && isFullyVerified(activeRevision);
                return (
                  <Fragment key={entry.entryId}>
                    <tr data-testid={`llm-catalog-row-${entry.entryId}`} className="border-b hover:bg-muted/50">
                      <td className="px-4 py-2">
                        <button
                          data-testid={`llm-catalog-row-${entry.entryId}-toggle`}
                          onClick={() => setExpandedId(expanded ? null : entry.entryId)}
                          aria-label={expanded
                            ? t('admin.llmProviderCatalog.actions.collapse')
                            : t('admin.llmProviderCatalog.actions.expand')}
                          className="p-1 rounded hover:bg-muted"
                        >
                          {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                        </button>
                      </td>
                      <td className="px-4 py-2 font-mono text-xs text-muted-foreground">{entry.slug}</td>
                      <td className="px-4 py-2">{entry.name}</td>
                      <td className="px-4 py-2">
                        <span
                          data-testid={`llm-catalog-row-${entry.entryId}-status`}
                          className={`inline-block border px-2 py-0.5 rounded text-xs ${statusStyles[entry.status]}`}
                        >
                          {t(/* i18n-dynamic */ `admin.llmProviderCatalog.status.${entry.status}`)}
                        </span>
                      </td>
                      <td className="px-4 py-2 text-muted-foreground">{entry.revisions.length}</td>
                      <td className="sticky right-0 bg-card px-4 py-2 text-right">
                        <div className="flex flex-col items-end gap-2 sm:flex-row sm:items-center sm:justify-end">
                          <button
                            data-testid={`llm-catalog-row-${entry.entryId}-add-revision`}
                            onClick={() => openRevisionForm(entry)}
                            className="px-2 py-1 text-xs border rounded hover:bg-muted"
                          >
                            {t('admin.llmProviderCatalog.actions.addRevision')}
                          </button>
                          {entry.status !== 'listed' && (
                            <button
                              data-testid={`llm-catalog-row-${entry.entryId}-list`}
                              onClick={() => void handleList(entry)}
                              disabled={!canList || statusChangingEntryId === entry.entryId}
                              aria-label={named(t('admin.llmProviderCatalog.actions.list'), entry.name)}
                              title={canList ? undefined : t('admin.llmProviderCatalog.revision.listBlocked')}
                              className="px-2 py-1 text-xs border rounded hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                              {t('admin.llmProviderCatalog.actions.list')}
                            </button>
                          )}
                          {entry.status !== 'delisted' && (
                            <button
                              data-testid={`llm-catalog-row-${entry.entryId}-delist`}
                              onClick={() => {
                                keepFocus();
                                clearDelistError();
                                setDelisting(entry);
                              }}
                              disabled={statusChangingEntryId === entry.entryId}
                              aria-label={named(t('admin.llmProviderCatalog.actions.delist'), entry.name)}
                              className="px-2 py-1 text-xs border rounded hover:bg-muted disabled:opacity-50"
                            >
                              {t('admin.llmProviderCatalog.actions.delist')}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td colSpan={6} className="px-4 py-3 bg-muted/50 border-b">
                          <div data-testid={`llm-catalog-revisions-${entry.entryId}`} className="space-y-3">
                            {entry.revisions.length === 0 ? (
                              <div className="text-xs text-muted-foreground">{t('admin.llmProviderCatalog.noRevisions')}</div>
                            ) : (
                              entry.revisions.map((revision) => {
                                const modelIds = Object.keys(revision.modelMap);
                                const allVerified = isFullyVerified(revision);
                                const isActive = entry.activeRevisionId === revision.revisionId;
                                return (
                                  <div
                                    key={revision.revisionId}
                                    data-testid={`llm-catalog-revision-${revision.revisionId}`}
                                    className="border rounded p-3 bg-card text-card-foreground space-y-2"
                                  >
                                    <div className="flex items-center justify-between">
                                      <div className="text-sm">
                                        <span className="font-medium">
                                          {t('admin.llmProviderCatalog.revision.baseUrl')}:
                                        </span>{' '}
                                        <span className="font-mono text-xs">{revision.baseUrl}</span>
                                        {isActive && (
                                          <span
                                            data-testid={`llm-catalog-revision-${revision.revisionId}-active-badge`}
                                            className={`ml-2 inline-block border px-2 py-0.5 rounded text-xs ${CHIP_TONE.info}`}
                                          >
                                            {t('admin.llmProviderCatalog.table.activeRevision')}
                                          </span>
                                        )}
                                      </div>
                                      <button
                                        data-testid={`llm-catalog-revision-${revision.revisionId}-activate`}
                                        onClick={() => handleActivate(entry, revision)}
                                        disabled={!allVerified || isActive || activatingRevisionId === revision.revisionId}
                                        aria-label={named(
                                          t('admin.llmProviderCatalog.actions.activate'),
                                          inRevision(entry, revision, revision.baseUrl, (other) => other.baseUrl === revision.baseUrl),
                                        )}
                                        title={allVerified ? undefined : t('admin.llmProviderCatalog.revision.activateBlocked')}
                                        className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                      >
                                        {t('admin.llmProviderCatalog.actions.activate')}
                                      </button>
                                    </div>
                                    <div className="text-xs text-muted-foreground">
                                      {t('admin.llmProviderCatalog.revision.authMode')}: {t(/* i18n-dynamic */ `admin.llmProviderCatalog.authModeOptions.${revision.authMode}`)}
                                    </div>
                                    <table className="w-full text-xs">
                                      <tbody>
                                        {modelIds.map((modelId) => {
                                          const verified = revision.verifiedModels.includes(modelId);
                                          return (
                                            <tr key={modelId} className="border-t">
                                              <td className="py-1 pr-2 font-mono">{modelId}</td>
                                              <td className="py-1 pr-2">
                                                {verified ? (
                                                  <span
                                                    data-testid={`llm-catalog-revision-${revision.revisionId}-${modelId}-verified-badge`}
                                                    className={`inline-flex items-center gap-1 border px-1.5 py-0.5 rounded ${CHIP_TONE.success}`}
                                                  >
                                                    <ShieldCheck className="w-3 h-3" /> {t('admin.llmProviderCatalog.revision.verified')}
                                                  </span>
                                                ) : (
                                                  <span className={`inline-flex items-center gap-1 border px-1.5 py-0.5 rounded ${CHIP_TONE.neutral}`}>
                                                    <ShieldQuestion className="w-3 h-3" /> {t('admin.llmProviderCatalog.revision.notVerified')}
                                                  </span>
                                                )}
                                              </td>
                                              <td className="py-1 text-right">
                                                <button
                                                  data-testid={`llm-catalog-revision-${revision.revisionId}-${modelId}-verify`}
                                                  onClick={() => openVerifyForm(entry, revision, modelId)}
                                                  className="p-1 rounded hover:bg-muted"
                                                  aria-label={named(
                                                    t('admin.llmProviderCatalog.actions.verify'),
                                                    inRevision(entry, revision, modelId, (other) => modelId in other.modelMap),
                                                  )}
                                                >
                                                  <Play className="w-3 h-3 text-blue-600" />
                                                </button>
                                              </td>
                                            </tr>
                                          );
                                        })}
                                      </tbody>
                                    </table>
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </StateRegion>

      {delisting && (
        <ConfirmDialog
          open
          startOnCancel
          onClose={() => {
            if (!delistBusy) setDelisting(null);
          }}
          onConfirm={() => void handleDelist(delisting)}
          title={t('admin.llmProviderCatalog.delistDialog.title', { name: delisting.name })}
          message={t('admin.llmProviderCatalog.delistDialog.message', { name: delisting.name })}
          confirmLabel={t('admin.llmProviderCatalog.actions.delist')}
          isLoading={delistBusy}
          dialogTestId="llm-catalog-delist-dialog"
          confirmTestId="llm-catalog-delist-confirm"
        >
          {delistError && <DialogError message={delistError} />}
        </ConfirmDialog>
      )}

      {revisionFormEntry && (
        <>
          <Dialog
            open
            onClose={revisionGuard.requestClose}
            title={t('admin.llmProviderCatalog.revisionForm.title', { name: revisionFormEntry.name })}
            labelledBy="llm-catalog-revision-title"
            maxWidth="2xl"
            className="max-h-[90vh] overflow-y-auto"
          >
            <div ref={revisionFormRef} data-testid="llm-catalog-revision-form-modal">
              <div className="px-6 py-4 border-b">
                <h2 id="llm-catalog-revision-title" className="text-lg font-medium">
                  {t('admin.llmProviderCatalog.revisionForm.title', { name: revisionFormEntry.name })}
                </h2>
              </div>
              <fieldset disabled={savingRevision} className="min-w-0 px-6 py-4 space-y-4">
                <DialogError message={revisionFormError ?? revisionError} />
                <div>
                  <label htmlFor="llm-catalog-revision-baseurl" className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.revisionForm.fields.baseUrl')}</label>
                  <input
                    id="llm-catalog-revision-baseurl"
                    data-testid="llm-catalog-revision-baseurl"
                    type="text"
                    value={revisionBaseUrl}
                    onChange={(e) => setRevisionBaseUrl(e.target.value)}
                    placeholder={t('admin.llmProviderCatalog.revisionForm.placeholders.baseUrl')}
                    className="w-full border rounded px-3 py-2 text-sm font-mono bg-background text-foreground dark:[color-scheme:dark]"
                  />
                </div>
                <div>
                  <label htmlFor="llm-catalog-revision-authmode" className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.revisionForm.fields.authMode')}</label>
                  <select
                    id="llm-catalog-revision-authmode"
                    data-testid="llm-catalog-revision-authmode"
                    value={revisionAuthMode}
                    onChange={(e) => setRevisionAuthMode(e.target.value as AuthMode)}
                    className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
                  >
                    <option value="x-api-key">{t('admin.llmProviderCatalog.authModeOptions.x-api-key')}</option>
                    <option value="bearer">{t('admin.llmProviderCatalog.authModeOptions.bearer')}</option>
                  </select>
                </div>
                <div>
                  <div className="font-medium text-sm mb-1">{t('admin.llmProviderCatalog.revisionForm.modelMap.title')}</div>
                  <p className="text-xs text-muted-foreground mb-2">{t('admin.llmProviderCatalog.revisionForm.modelMap.description')}</p>
                  <div className="space-y-2">
                    {mappableModelIds.map((modelId) => {
                      const row = modelMapDraft[modelId] ?? emptyModelMapDraft([modelId])[modelId]!;
                      const priceErrorId = `llm-catalog-modelmap-${modelId}-price-error`;
                      const priceInvalid = (text: string) => pricesChecked && parsePrice(text) === null;
                      return (
                        <div key={modelId} data-testid={`llm-catalog-modelmap-${modelId}`} className="border rounded p-2">
                          <label className="flex items-center gap-2 text-xs font-mono mb-2">
                            <input
                              data-testid={`llm-catalog-modelmap-${modelId}-included`}
                              type="checkbox"
                              checked={row.included}
                              onChange={(e) => updateModelMapRow(modelId, { included: e.target.checked })}
                            />
                            {modelId}
                          </label>
                          {row.included && (
                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                              <label className="col-span-2 flex min-w-0 flex-col justify-end gap-1 text-xs">
                                <span>{t('admin.llmProviderCatalog.revisionForm.modelMap.providerModel')}</span>
                                <input
                                  data-testid={`llm-catalog-modelmap-${modelId}-providermodel`}
                                  type="text"
                                  value={row.providerModel}
                                  onChange={(e) => updateModelMapRow(modelId, { providerModel: e.target.value })}
                                  className="w-full border rounded px-2 py-1 text-xs font-mono bg-background text-foreground dark:[color-scheme:dark]"
                                />
                              </label>
                              {PRICE_FIELDS.map(({ key, testId, label }) => (
                                <label key={key} className="flex min-w-0 flex-col justify-end gap-1 text-xs">
                                  <span className="hyphens-auto wrap-break-word">{t(/* i18n-dynamic */ `admin.llmProviderCatalog.revisionForm.modelMap.${label}`)}</span>
                                  <input
                                    data-testid={`llm-catalog-modelmap-${modelId}-${testId}`}
                                    type="number"
                                    min={0}
                                    step={1}
                                    value={row[key]}
                                    onChange={(e) => updateModelMapRow(modelId, { [key]: e.target.value })}
                                    aria-invalid={priceInvalid(row[key]) || undefined}
                                    aria-describedby={priceInvalid(row[key]) ? priceErrorId : undefined}
                                    className="w-full border rounded px-2 py-1 text-xs bg-background text-foreground aria-[invalid=true]:border-destructive dark:[color-scheme:dark]"
                                  />
                                </label>
                              ))}
                              {PRICE_FIELDS.some(({ key }) => priceInvalid(row[key])) && (
                                <p id={priceErrorId} className="col-span-2 text-xs sm:col-span-6 text-destructive">
                                  {t('admin.llmProviderCatalog.revisionForm.errors.priceMissing')}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <label htmlFor="llm-catalog-revision-datanote" className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.revisionForm.fields.dataNote')}</label>
                  <textarea
                    id="llm-catalog-revision-datanote"
                    data-testid="llm-catalog-revision-datanote"
                    value={revisionDataNote}
                    onChange={(e) => setRevisionDataNote(e.target.value)}
                    placeholder={t('admin.llmProviderCatalog.revisionForm.placeholders.dataNote')}
                    rows={2}
                    className="w-full border rounded px-3 py-2 text-sm bg-background text-foreground dark:[color-scheme:dark]"
                  />
                </div>
              </fieldset>
              <div className="flex items-center justify-end gap-2 border-t px-6 py-3">
                <button
                  data-testid="llm-catalog-revision-cancel"
                  onClick={revisionGuard.requestClose}
                  disabled={savingRevision}
                  className="px-3 py-2 text-sm text-foreground hover:bg-muted/50 rounded"
                >
                  {t('admin.llmProviderCatalog.revisionForm.cancel')}
                </button>
                <button
                  data-testid="llm-catalog-revision-submit"
                  onClick={() => void handleCreateRevision(revisionFormEntry)}
                  disabled={!revisionBaseUrl.trim() || savingRevision}
                  className="px-3 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50 flex items-center gap-2"
                >
                  {savingRevision && <Loader2 className="w-4 h-4 animate-spin" />}
                  {t('admin.llmProviderCatalog.revisionForm.submit')}
                </button>
              </div>
            </div>
          </Dialog>
          {revisionGuard.discardDialog}
        </>
      )}

      {verifyTarget && (
        <>
          <Dialog
            open
            onClose={verifyGuard.requestClose}
            title={t('admin.llmProviderCatalog.verifyForm.title', { model: verifyTarget.modelId })}
            labelledBy="llm-catalog-verify-title"
            maxWidth="md"
            className="max-h-[90vh] overflow-y-auto"
          >
            <div data-testid="llm-catalog-verify-modal">
            <div className="px-6 py-4 border-b">
              <h2 id="llm-catalog-verify-title" className="text-lg font-medium [overflow-wrap:anywhere]">
                {t('admin.llmProviderCatalog.verifyForm.title', { model: verifyTarget.modelId })}
              </h2>
            </div>
            <div className="px-6 py-4 space-y-3">
              {/* Two revisions can map the same model. */}
              <RecordFacts
                layout="side"
                facts={[
                  { id: 'name', label: t('admin.llmProviderCatalog.table.name'), value: verifyTarget.entryName },
                  { id: 'revision', label: t('admin.llmProviderCatalog.verifyForm.revision'), value: verifyTarget.revision.revision },
                  { id: 'baseUrl', label: t('admin.llmProviderCatalog.revision.baseUrl'), value: <span className="font-mono text-xs [overflow-wrap:anywhere]">{verifyTarget.revision.baseUrl}</span> },
                ]}
              />
              <p className="text-xs text-muted-foreground">{t('admin.llmProviderCatalog.verifyForm.description')}</p>
              <div>
                <label htmlFor="llm-catalog-verify-key" className="block text-sm font-medium mb-1">{t('admin.llmProviderCatalog.verifyForm.apiKeyLabel')}</label>
                <input
                  id="llm-catalog-verify-key"
                  data-testid="llm-catalog-verify-apikey"
                  type="password"
                  value={verifyApiKey}
                  readOnly={verifyRunning}
                  onChange={(e) => setVerifyApiKey(e.target.value)}
                  placeholder={t('admin.llmProviderCatalog.verifyForm.apiKeyPlaceholder')}
                  className="w-full border rounded px-3 py-2 text-sm font-mono bg-background text-foreground dark:[color-scheme:dark]"
                  autoComplete="off"
                />
              </div>
              {/* A refused request has no result: one alert at a time. */}
              {verifyError ? <DialogError message={verifyError} /> : <VerificationResult result={verifyResult} />}
            </div>
            <div className="flex items-center justify-end gap-2 border-t px-6 py-3">
              <button
                data-testid="llm-catalog-verify-cancel"
                onClick={verifyGuard.requestClose}
                disabled={verifyRunning}
                className="px-3 py-2 text-sm text-foreground hover:bg-muted/50 rounded"
              >
                {t('admin.llmProviderCatalog.verifyForm.cancel')}
              </button>
              <button
                data-testid="llm-catalog-verify-submit"
                onClick={handleRunVerification}
                // Not `disabled`: the focus stays here while the check runs and when the key is cleared after it.
                aria-disabled={!verifyApiKey.trim() || verifyRunning}
                aria-busy={verifyRunning}
                className="px-3 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 aria-disabled:opacity-50 aria-disabled:cursor-not-allowed flex items-center gap-2"
              >
                {verifyRunning && <Loader2 className="w-4 h-4 animate-spin" />}
                {verifyRunning ? t('admin.llmProviderCatalog.verifyForm.running') : t('admin.llmProviderCatalog.verifyForm.submit')}
              </button>
            </div>
            </div>
          </Dialog>
          {verifyGuard.discardDialog}
        </>
      )}
    </div>
  );
}
