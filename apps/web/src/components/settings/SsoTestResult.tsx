import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';

/** The answer of `POST /sso/providers/:id/test`. A refusal by the route has only `error`. */
export type SsoTestAnswer = {
  success?: boolean;
  error?: string;
  /** Present only when the issuer's public document was read. */
  discovery?: {
    issuer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userInfoEndpoint: string;
  };
};

/** `null` while the test runs. `issuer` is the URL that was saved when the test started, or null when that is unknown. */
export type SsoConnectionTest = { issuer: string | null; answer: SsoTestAnswer | null };

const BOX = 'flex items-start gap-3 rounded-md border p-4 text-sm';

/**
 * What a connection test found, and what it did not try. One status region for the wait and the
 * result: it is read out only when it is in the page before its text, so mount it with `null` first.
 */
export default function SsoTestResult({ test, unsaved = false }: { test: SsoConnectionTest | null; unsaved?: boolean }) {
  const { t } = useTranslation('settings');
  return (
    <div role="status">
      {test && (test.answer
        ? <Answer answer={test.answer} issuer={test.issuer} unsaved={unsaved} />
        : <p className="text-sm text-muted-foreground">{t('ssoProviderForm.testing')}</p>)}
    </div>
  );
}

function Answer({ answer, issuer, unsaved }: { answer: SsoTestAnswer; issuer: string | null; unsaved: boolean }) {
  const { t } = useTranslation('settings');
  const { discovery } = answer;
  // An ID token is accepted only from exactly the saved issuer.
  const otherIssuer = discovery && issuer && discovery.issuer !== issuer ? discovery.issuer : null;
  const usedIssuer = issuer && (
    <p className="mt-1 break-words text-muted-foreground">{t('ssoTestResult.savedIssuer', { issuer })}</p>
  );

  return (
    <div className="space-y-3" data-testid="sso-test-result">
      {answer.success && discovery ? (
        <>
          <div className={`${BOX} ${otherIssuer ? 'border-warning/40 bg-warning/10' : 'border-success/40 bg-success/10'}`}>
            {otherIssuer
              ? <AlertTriangle className="h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
              : <CheckCircle2 className="h-5 w-5 shrink-0 text-success" aria-hidden="true" />}
            <div className="min-w-0">
              <p className="font-medium">{t('ssoTestResult.reached')}</p>
              <p className="mt-1 break-words">{t('ssoTestResult.reachedDetail')}</p>
              {usedIssuer}
              {otherIssuer && (
                <p className="mt-1 break-words font-medium" data-testid="sso-test-other-issuer">
                  {t('ssoTestResult.otherIssuer', { issuer: otherIssuer })}</p>
              )}
              <p className="mt-1">{t('ssoTestResult.notTried', { action: t('ssoCallbackAddress.testSignIn') })}</p>
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">{t('ssoProvidersPage.discoveredEndpoints')}</p>
            <div className="space-y-1 break-all rounded-md border bg-muted/40 p-3 font-mono text-xs">
              <p><span className="text-muted-foreground">{t('ssoProvidersPage.issuer')}</span> {discovery.issuer}</p>
              <p><span className="text-muted-foreground">{t('ssoProvidersPage.auth')}</span> {discovery.authorizationEndpoint}</p>
              <p><span className="text-muted-foreground">{t('ssoProvidersPage.token')}</span> {discovery.tokenEndpoint}</p>
              <p><span className="text-muted-foreground">{t('ssoProvidersPage.userInfo')}</span> {discovery.userInfoEndpoint}</p>
            </div>
          </div>
        </>
      ) : answer.success ? (
        <div className={`${BOX} border-warning/40 bg-warning/10`}>
          <AlertTriangle className="h-5 w-5 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-medium">{t('ssoTestResult.nothingTested')}</p>
            <p className="mt-1">{t('ssoTestResult.noIssuerSaved')}</p>
          </div>
        </div>
      ) : (
        <div className={`${BOX} border-destructive/40 bg-destructive/10`}>
          <XCircle className="h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-medium text-destructive">{t('ssoProvidersPage.testFailed')}</p>
            <p className="mt-1 break-words">{answer.error || t('ssoProvidersPage.unableToConnectToTheIdentityProvider')}</p>
            {usedIssuer}
          </div>
        </div>
      )}
      {unsaved && (
        <p className="text-sm font-medium" data-testid="sso-test-unsaved">{t('ssoTestResult.unsavedNotTried')}</p>
      )}
    </div>
  );
}
