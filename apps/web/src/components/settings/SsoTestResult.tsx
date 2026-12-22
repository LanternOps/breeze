import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlert, CircleCheck } from 'lucide-react';
import '@/lib/i18n';

/** Answer of `POST /sso/providers/:id/test`, or a request that failed. */
export type SsoTestOutcome = {
  success: boolean;
  error?: string;
  code?: string;
  discovery?: {
    issuer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    userInfoEndpoint: string;
  };
};

type Props = {
  result: SsoTestOutcome;
  /** The form is open: say that the saved settings were tested, not what is typed. */
  testedSaved?: boolean;
};

/**
 * What the connection test tried. It reads the issuer's public document and
 * nothing else, so a pass says that the issuer answers, not that sign-in works.
 */
export default function SsoTestResult({ result, testedSaved = false }: Props): JSX.Element {
  const { t } = useTranslation('settings');
  const Icon = result.success ? CircleCheck : CircleAlert;
  const nothingTested = result.code === 'sso_test_no_issuer';
  // Only this answer comes from the issuer; any other failure is the test itself not running.
  const issuerFailed = result.code === 'sso_test_issuer_unreachable';
  const { discovery } = result;
  return (
    <div role={result.success ? 'status' : 'alert'} data-testid="sso-test-result" className="space-y-4">
      <div
        className={result.success
          ? 'flex items-start gap-3 rounded-md border border-success/40 bg-success/10 p-4'
          : 'flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-4'}
      >
        <Icon className={result.success ? 'h-6 w-6 shrink-0 text-success' : 'h-6 w-6 shrink-0 text-destructive'} aria-hidden="true" />
        <div className="min-w-0 space-y-1 text-sm">
          <h3 className="font-medium">
            {result.success ? t('ssoTestResult.issuerReached') : nothingTested ? t('ssoTestResult.nothingTested') : issuerFailed ? t('ssoTestResult.issuerNotReached') : t('ssoTestResult.testNotRun')}
          </h3>
          {result.success ? (
            <p>{t('ssoTestResult.signInNotTested')}</p>
          ) : nothingTested ? (
            <p>{t('ssoTestResult.noIssuer')}</p>
          ) : (
            <>
              <p className="break-words">{result.error || t('ssoProvidersPage.testFailed')}</p>
              {issuerFailed && <p className="text-muted-foreground">{t('ssoTestResult.checkIssuer')}</p>}
            </>
          )}
          {testedSaved && (result.success || issuerFailed || nothingTested) && <p className="text-muted-foreground">{t('ssoTestResult.savedSettingsTested')}</p>}
        </div>
      </div>

      {result.success && discovery && (
        <div className="space-y-2">
          <h4 className="text-sm font-medium">{t('ssoProvidersPage.discoveredEndpoints')}</h4>
          <div className="space-y-1 break-all rounded-md border bg-muted/40 p-3 font-mono text-xs">
            <p><span className="text-muted-foreground">{t('ssoProvidersPage.issuer')}</span> {discovery.issuer}</p>
            <p><span className="text-muted-foreground">{t('ssoProvidersPage.auth')}</span> {discovery.authorizationEndpoint}</p>
            <p><span className="text-muted-foreground">{t('ssoProvidersPage.token')}</span> {discovery.tokenEndpoint}</p>
            <p><span className="text-muted-foreground">{t('ssoProvidersPage.userInfo')}</span> {discovery.userInfoEndpoint}</p>
          </div>
        </div>
      )}
    </div>
  );
}
