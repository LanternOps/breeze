import { useCallback, useEffect, useRef, useState } from 'react';
import { X, ChevronRight, ChevronLeft, CheckCircle2, Loader2, ExternalLink, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { useUnsavedForm } from '../settings/unsavedForms';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import FeatureGate from '../shared/FeatureGate';
import ReadFailed from '../shared/ReadFailed';
import { runC2cAction } from './c2cAction';
import { useProviderLabel } from './c2cCells';

interface C2CConnectionWizardProps {
  /** The organization the page showed when it opened the wizard. */
  orgId: string;
  onClose: () => void;
  onComplete: () => void;
  /** The list must be read again: whether the connection was saved is not known, or the answer came after the wizard was closed. */
  onReload?: () => void;
}

type Provider = 'microsoft_365' | 'google_workspace';
type Step = 1 | 2 | 3 | 4;
type AuthMode = 'platform' | 'manual';

const SCOPES: Record<Provider, readonly string[]> = {
  microsoft_365: ['mailbox', 'onedrive', 'sharepoint', 'teams'],
  google_workspace: ['gmail', 'drive', 'calendar'],
};
/** The name a connection starts with. */
const DEFAULT_NAMES: Record<Provider, string> = { microsoft_365: 'Microsoft 365', google_workspace: 'Google Workspace' };
/** What `POST /c2c/connections` takes at most. */
const NAME_LIMIT = 200;

// Cloud Backup is a hidden feature in the feature maturity registry. The
// wizard body (and its c2c requests) mounts only while the server previews it.
export default function C2CConnectionWizard(props: C2CConnectionWizardProps) {
  return (
    <FeatureGate feature="c2c_backup">
      <C2CConnectionWizardBody {...props} />
    </FeatureGate>
  );
}

function C2CConnectionWizardBody({ orgId, onClose, onComplete, onReload }: C2CConnectionWizardProps) {
  const { t } = useTranslation('common');
  const providerLabel = useProviderLabel();
  const [step, setStep] = useState<Step>(1);
  const [provider, setProvider] = useState<Provider | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode>('manual');
  // null: not known yet, or the check failed (`platformCheckFailed`).
  const [platformAppAvailable, setPlatformAppAvailable] = useState<boolean | null>(null);
  const [platformCheckFailed, setPlatformCheckFailed] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [redirecting, setRedirecting] = useState(false);

  // False once the wizard was closed: an answer that comes later belongs to no wizard on the page.
  const mounted = useRef(true);
  // The consent request whose answer still counts; none once the person went back or closed the wizard.
  const consentRequest = useRef<symbol | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      consentRequest.current = null;
    };
  }, []);

  const scopeNames = selectedScopes
    .map((scope) => t(/* i18n-dynamic */ `longTail.c2c.C2CConnectionWizard.scopes.${scope}`))
    .join(', ');
  const entered = provider !== null
    && (displayName !== DEFAULT_NAMES[provider] || [tenantId, clientId, clientSecret].some(Boolean) || selectedScopes.length > 0);
  // The way to Microsoft is the wizard's own next step, not a loss.
  useUnsavedForm(entered && !redirecting);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: entered, busy: saving, onClose, holdsPage: false });

  const goBack = () => {
    if (saving) return;
    if (step === 1) {
      requestClose();
      return;
    }
    consentRequest.current = null;
    setRedirecting(false);
    setSaveError(undefined);
    setStep((step - 1) as Step);
  };

  // What was entered for one provider means nothing to the other.
  const startWith = (next: Provider) => {
    setProvider(next);
    setDisplayName(DEFAULT_NAMES[next]);
    setTenantId('');
    setClientId('');
    setClientSecret('');
    setSelectedScopes([]);
  };
  const nextProvider = useRef<Provider | null>(null);
  const { requestClose: requestProvider, discardDialog: providerDialog } = useDiscardGuard({
    dirty: entered,
    holdsPage: false,
    onClose: () => {
      if (nextProvider.current) startWith(nextProvider.current);
    },
    question: {
      title: t('settings:discardChanges.title'),
      message: t('longTail.c2c.C2CConnectionWizard.changeProvider', { provider: providerLabel(provider ?? '') }),
      confirmLabel: t('settings:discardChanges.confirm'),
    },
  });
  const chooseProvider = (next: Provider) => {
    if (next === provider) return;
    nextProvider.current = next;
    requestProvider();
  };

  // Check if platform multi-tenant app is available. A check that failed is not
  // "not available": it is said, and can be repeated.
  const checkPlatformApp = useCallback(async () => {
    try {
      const res = await fetchWithAuth('/c2c/m365/config', { orgIdOverride: orgId });
      if (res.status === 401) return; // auth redirect handles it
      const available: unknown = res.ok ? (await res.json())?.platformAppAvailable : undefined;
      if (typeof available !== 'boolean') throw new Error(`no usable answer (${res.status})`);
      setPlatformAppAvailable(available);
      setPlatformCheckFailed(false);
    } catch (err) {
      console.error('[C2CWizard] Failed to check platform app availability:', err);
      setPlatformCheckFailed(true);
    }
  }, [orgId]);
  useEffect(() => {
    void checkPlatformApp();
  }, [checkPlatformApp]);

  // Platform auth is the default where it is available. An answer that comes once the
  // person is past the first step changes no form under their hands: step 2 offers the switch.
  const onFirstStep = useRef(true);
  onFirstStep.current = step === 1;
  useEffect(() => {
    if (!onFirstStep.current) return;
    setAuthMode(provider === 'microsoft_365' && platformAppAvailable ? 'platform' : 'manual');
  }, [provider, platformAppAvailable]);

  const platformCheckError = provider === 'microsoft_365' && platformCheckFailed && (
    <ReadFailed
      variant="warning"
      message={t('longTail.c2c.C2CConnectionWizard.platformCheckFailed')}
      onRetry={checkPlatformApp}
      testId="c2c-platform-check-error"
      retryTestId="c2c-platform-check-retry"
    />
  );

  const toggleScope = useCallback((scopeId: string) => {
    setSelectedScopes((prev) =>
      prev.includes(scopeId) ? prev.filter((s) => s !== scopeId) : [...prev, scopeId]
    );
  }, []);

  const handleGrantAccess = useCallback(async () => {
    if (consentRequest.current) return;
    const token = Symbol('consent');
    consentRequest.current = token;
    setRedirecting(true);
    setSaveError(undefined);
    try {
      const params = new URLSearchParams();
      if (displayName) params.set('displayName', displayName);
      if (selectedScopes.length > 0) params.set('scopes', selectedScopes.join(','));

      const res = await fetchWithAuth(`/c2c/m365/consent-url?${params.toString()}`, { orgIdOverride: orgId });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? t('longTail.c2c.C2CConnectionWizard.errors.generateConsentUrl'));
      }

      const data = await res.json();
      if (consentRequest.current !== token) return;
      if (data?.url) {
        window.location.href = data.url;
      } else {
        throw new Error(t('longTail.c2c.C2CConnectionWizard.errors.noConsentUrl'));
      }
    } catch (err) {
      if (consentRequest.current !== token) return;
      consentRequest.current = null;
      setRedirecting(false);
      setSaveError(err instanceof Error ? err.message : t('longTail.c2c.C2CConnectionWizard.errors.initiateConsentFlow'));
    }
  }, [orgId, displayName, selectedScopes, t]);

  const inFlight = useRef(false);
  const handleSave = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setSaveError(undefined);
    const outcome = await runC2cAction({
      orgId,
      request: () => fetchWithAuth('/c2c/connections', {
        method: 'POST',
        orgIdOverride: orgId,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider,
          displayName,
          tenantId: tenantId || undefined,
          clientId,
          clientSecret,
          scopes: selectedScopes.join(','),
          authMethod: 'manual',
        }),
      }),
      errorFallback: t('longTail.c2c.C2CConnectionWizard.errors.saveConnection'),
      unknownMessage: t('longTail.c2c.C2CConnectionWizard.errors.saveUnknown'),
      successMessage: t('longTail.c2c.C2CConnectionWizard.saved', { name: displayName.trim() }),
    });
    if (!mounted.current) {
      if (outcome.kind === 'done' || outcome.kind === 'unknown') onReload?.();
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === 'done') onComplete();
    else if (outcome.kind === 'refused') setSaveError(outcome.message);
    else if (outcome.kind === 'unknown') {
      setSaveError(t('longTail.c2c.C2CConnectionWizard.errors.saveUnknown'));
      onReload?.();
    }
  }, [orgId, provider, displayName, tenantId, clientId, clientSecret, selectedScopes, onComplete, onReload, t]);

  // For platform auth mode, steps 2+3 are merged: credentials/scopes in one step
  const isPlatformMode = provider === 'microsoft_365' && platformAppAvailable && authMode === 'platform';
  const stepLabels = isPlatformMode
    ? [
        t('longTail.c2c.C2CConnectionWizard.steps.provider'),
        t('longTail.c2c.C2CConnectionWizard.steps.grantAccess'),
        t('longTail.c2c.C2CConnectionWizard.steps.confirm'),
      ]
    : [
        t('longTail.c2c.C2CConnectionWizard.steps.provider'),
        t('longTail.c2c.C2CConnectionWizard.steps.credentials'),
        t('longTail.c2c.C2CConnectionWizard.steps.scope'),
        t('common:actions.save'),
      ];
  const totalSteps = isPlatformMode ? 3 : 4;

  // The save refuses a connection without a name; the way over Microsoft gives it one.
  const nameOk = displayName.trim().length > 0 && displayName.length <= NAME_LIMIT;

  const canProceed = (): boolean => {
    if (step === 1) return provider !== null;
    if (isPlatformMode) {
      if (step === 2) return selectedScopes.length > 0;
      return false; // step 3 is confirm, handled by Grant Access button
    }
    // Manual mode
    if (step === 2) return nameOk && clientId.trim().length > 0 && clientSecret.trim().length > 0;
    if (step === 3) return selectedScopes.length > 0;
    return true;
  };

  return (
    <>
      <Dialog open onClose={requestClose} title={t('longTail.c2c.C2CConnectionWizard.title')} labelledBy="c2c-wizard-title" maxWidth="lg" alignTop>
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 id="c2c-wizard-title" className="text-lg font-semibold">{t('longTail.c2c.C2CConnectionWizard.title')}</h2>
          <button
            type="button"
            onClick={requestClose}
            aria-label={t('common:actions.close')}
            aria-disabled={saving || undefined}
            className="rounded p-1 hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Step indicator */}
        <ol className="flex flex-wrap items-center gap-2 border-b px-6 py-3">
          {stepLabels.map((label, i) => {
            const stepNum = (i + 1) as Step;
            return (
              <li key={label} aria-current={step === stepNum ? 'step' : undefined} className="flex items-center gap-2">
                {i > 0 && <div className="h-px w-4 bg-border" />}
                <div
                  className={cn(
                    'flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium',
                    step === stepNum
                      ? 'bg-primary text-primary-foreground'
                      : step > stepNum
                        ? 'bg-emerald-500 text-white'
                        : 'bg-muted text-muted-foreground'
                  )}
                >
                  {step > stepNum ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="sr-only">{stepNum}</span>
                    </>
                  ) : stepNum}
                </div>
                <span className={cn('text-xs', step === stepNum ? 'font-medium' : 'text-muted-foreground')}>
                  {label}
                </span>
              </li>
            );
          })}
        </ol>

        <div className="p-6 space-y-4">
          {/* Step 1: Provider */}
          {step === 1 && (
            <div className="space-y-3">
              <p id="c2c-wizard-provider-label" className="text-sm text-muted-foreground">{t('longTail.c2c.C2CConnectionWizard.selectProvider')}</p>
              <div role="group" aria-labelledby="c2c-wizard-provider-label" className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => chooseProvider('microsoft_365')}
                  aria-pressed={provider === 'microsoft_365'}
                  className={cn(
                    'flex flex-col items-center gap-2 rounded-lg border p-6 transition-colors',
                    provider === 'microsoft_365' ? 'border-primary bg-primary/5' : 'hover:bg-muted'
                  )}
                >
                  <div className="flex h-12 w-12 items-center justify-center rounded bg-[#0078d4]/10 text-[#0078d4]">
                    <span className="text-xl font-bold">M</span>
                  </div>
                  <span className="text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.providers.microsoft365')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => chooseProvider('google_workspace')}
                  aria-pressed={provider === 'google_workspace'}
                  className={cn(
                    'flex flex-col items-center gap-2 rounded-lg border p-6 transition-colors',
                    provider === 'google_workspace' ? 'border-primary bg-primary/5' : 'hover:bg-muted'
                  )}
                >
                  <div className="flex h-12 w-12 items-center justify-center rounded bg-[#4285f4]/10 text-[#4285f4]">
                    <span className="text-xl font-bold">G</span>
                  </div>
                  <span className="text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.providers.googleWorkspace')}</span>
                </button>
              </div>
              {platformCheckError}
            </div>
          )}

          {/* Step 2: Platform mode — Grant Access with scopes */}
          {step === 2 && isPlatformMode && (
            <div className="space-y-4">
              <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-950/30">
                <p className="text-sm font-medium text-blue-900 dark:text-blue-200">
                  {t('longTail.c2c.C2CConnectionWizard.oneClickTitle')}
                </p>
                <p className="mt-1 text-xs text-blue-700 dark:text-blue-300">
                  {t('longTail.c2c.C2CConnectionWizard.oneClickDescription')}
                </p>
              </div>

              <div>
                <label htmlFor="c2c-wizard-grant-name" className="mb-1 block text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.displayName')}</label>
                <input
                  id="c2c-wizard-grant-name"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  placeholder={t('longTail.c2c.C2CConnectionWizard.displayNamePlaceholder')}
                />
              </div>

              <div role="group" aria-labelledby="c2c-wizard-scope-label" className="space-y-2">
                <p id="c2c-wizard-scope-label" className="text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.selectBackupScope')}</p>
                {provider && SCOPES[provider].map((scope) => (
                  <label
                    key={scope}
                    className={cn(
                      'flex items-center gap-3 rounded-md border p-3 cursor-pointer transition-colors',
                      selectedScopes.includes(scope) ? 'border-primary bg-primary/5' : 'hover:bg-muted'
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(scope)}
                      onChange={() => toggleScope(scope)}
                      className="h-4 w-4 rounded border-gray-300"
                    />
                    <span className="text-sm font-medium">{t(/* i18n-dynamic */ `longTail.c2c.C2CConnectionWizard.scopes.${scope}`)}</span>
                  </label>
                ))}
              </div>

              {saveError && (
                <p role="alert" className="text-sm text-destructive">{saveError}</p>
              )}

              {/* Manual fallback */}
              <div className="border-t pt-3">
                <button
                  type="button"
                  onClick={() => setShowManualFallback(!showManualFallback)}
                  aria-expanded={showManualFallback}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  <ChevronDown className={cn('h-3 w-3 transition-transform', showManualFallback && 'rotate-180')} />
                  {t('longTail.c2c.C2CConnectionWizard.useOwnAppRegistration')}
                </button>
                {showManualFallback && (
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => { setAuthMode('manual'); setShowManualFallback(false); }}
                      className="text-xs text-primary underline hover:no-underline"
                    >
                      {t('longTail.c2c.C2CConnectionWizard.switchToManual')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Step 2: Manual mode — Credentials */}
          {step === 2 && !isPlatformMode && (
            <div className="space-y-4">
              {platformCheckError}
              {provider === 'microsoft_365' && platformAppAvailable && authMode === 'manual' && (
                <button
                  type="button"
                  onClick={() => setAuthMode('platform')}
                  className="w-full rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-left text-xs text-blue-700 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-300 dark:hover:bg-blue-950/50"
                >
                  {t('longTail.c2c.C2CConnectionWizard.switchToGrantAccess')}
                </button>
              )}
              <p className="text-sm text-muted-foreground">
                {t('longTail.c2c.C2CConnectionWizard.enterCredentials', {
                  provider: provider === 'microsoft_365'
                    ? t('longTail.c2c.C2CConnectionWizard.providers.azureAd')
                    : t('longTail.c2c.C2CConnectionWizard.providers.googleCloud'),
                })}
              </p>
              <div>
                <label htmlFor="c2c-wizard-name" className="mb-1 block text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.displayName')}</label>
                <input
                  id="c2c-wizard-name"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  placeholder={t('longTail.c2c.C2CConnectionWizard.manualDisplayNamePlaceholder')}
                  aria-describedby={nameOk ? undefined : 'c2c-wizard-name-problem'}
                />
                {!nameOk && (
                  <p id="c2c-wizard-name-problem" className="mt-1 text-xs text-destructive">{t('longTail.c2c.configForm.problems.name')}</p>
                )}
              </div>
              {provider === 'microsoft_365' && (
                <div>
                  <label htmlFor="c2c-wizard-tenant" className="mb-1 block text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.tenantId')}</label>
                  <input
                    id="c2c-wizard-tenant"
                    type="text"
                    value={tenantId}
                    onChange={(e) => setTenantId(e.target.value)}
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm font-mono"
                    placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  />
                </div>
              )}
              <div>
                <label htmlFor="c2c-wizard-client" className="mb-1 block text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.clientId')}</label>
                <input
                  id="c2c-wizard-client"
                  type="text"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm font-mono"
                  placeholder={t('longTail.c2c.C2CConnectionWizard.clientIdPlaceholder')}
                />
              </div>
              <div>
                <label htmlFor="c2c-wizard-secret" className="mb-1 block text-sm font-medium">{t('longTail.c2c.C2CConnectionWizard.clientSecret')}</label>
                <input
                  id="c2c-wizard-secret"
                  type="password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  className="w-full rounded-md border bg-background px-3 py-2 text-sm font-mono"
                  placeholder={t('longTail.c2c.C2CConnectionWizard.clientSecretPlaceholder')}
                />
              </div>
            </div>
          )}

          {/* Step 3: Manual mode — Scope selection */}
          {step === 3 && !isPlatformMode && provider && (
            <div className="space-y-3">
              <p id="c2c-wizard-scope-label" className="text-sm text-muted-foreground">{t('longTail.c2c.C2CConnectionWizard.selectBackupScopeSentence')}</p>
              <div role="group" aria-labelledby="c2c-wizard-scope-label" className="space-y-2">
                {SCOPES[provider].map((scope) => (
                  <label
                    key={scope}
                    className={cn(
                      'flex items-center gap-3 rounded-md border p-3 cursor-pointer transition-colors',
                      selectedScopes.includes(scope) ? 'border-primary bg-primary/5' : 'hover:bg-muted'
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(scope)}
                      onChange={() => toggleScope(scope)}
                      className="h-4 w-4 rounded border-gray-300"
                    />
                    <span className="text-sm font-medium">{t(/* i18n-dynamic */ `longTail.c2c.C2CConnectionWizard.scopes.${scope}`)}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {/* Step 3: Platform mode — Confirmation / Grant Access */}
          {step === 3 && isPlatformMode && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {t('longTail.c2c.C2CConnectionWizard.reviewGrantAccess')}
              </p>
              <div className="rounded-lg border p-4 space-y-2 text-sm">
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.provider')}</span> {t('longTail.c2c.C2CConnectionWizard.providers.microsoft365')}</p>
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.displayName')}</span> {displayName}</p>
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.scopes')}</span> {scopeNames}</p>
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.auth')}</span> {t('longTail.c2c.C2CConnectionWizard.platformAppConsent')}</p>
              </div>
              <button
                type="button"
                onClick={handleGrantAccess}
                aria-disabled={redirecting || undefined}
                className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-[#0078d4] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#006cbe] aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {redirecting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ExternalLink className="h-4 w-4" />
                )}
                {redirecting ? t('longTail.c2c.C2CConnectionWizard.redirectingToMicrosoft') : t('longTail.c2c.C2CConnectionWizard.grantAccessWithMicrosoft')}
              </button>
              {saveError && (
                <p role="alert" className="text-sm text-destructive">{saveError}</p>
              )}
            </div>
          )}

          {/* Step 4: Manual mode — Save */}
          {step === 4 && !isPlatformMode && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                {t('longTail.c2c.C2CConnectionWizard.validationUnavailable')}
              </p>
              <div className="rounded-lg border p-4 space-y-2 text-sm">
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.provider')}</span> {provider === 'microsoft_365' ? t('longTail.c2c.C2CConnectionWizard.providers.microsoft365') : t('longTail.c2c.C2CConnectionWizard.providers.googleWorkspace')}</p>
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.displayName')}</span> {displayName}</p>
                {tenantId && <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.tenantId')}</span> {tenantId.slice(0, 8)}...</p>}
                <p><span className="font-medium">{t('longTail.c2c.C2CConnectionWizard.summary.scopes')}</span> {scopeNames}</p>
              </div>
              {saveError && (
                <p role="alert" className="text-sm text-destructive">{saveError}</p>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t px-6 py-4">
          <button
            type="button"
            onClick={goBack}
            aria-disabled={saving || undefined}
            className="inline-flex items-center gap-1 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <ChevronLeft className="h-4 w-4" /> {step === 1 ? t('common:actions.cancel') : t('common:actions.back')}
          </button>
          {step < totalSteps ? (
            <button
              type="button"
              onClick={() => setStep((step + 1) as Step)}
              disabled={!canProceed()}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {t('common:actions.next')} <ChevronRight className="h-4 w-4" />
            </button>
          ) : !isPlatformMode ? (
            <button
              type="button"
              onClick={handleSave}
              aria-disabled={saving || undefined}
              className="inline-flex items-center gap-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t('longTail.c2c.C2CConnectionWizard.saveConnection')}
            </button>
          ) : null}
        </div>
      </Dialog>
      {discardDialog}
      {providerDialog}
    </>
  );
}
