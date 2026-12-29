import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FeatureKey } from '@breeze/shared';
import { useFeatureAvailable } from '../../lib/featureMaturity';

export interface FeatureGateProps {
  /** Feature maturity registry key (`@breeze/shared` FEATURE_MATURITY). */
  feature: FeatureKey;
  /** 'page': unavailable renders the not-found panel. 'section' (tab, button, mode): renders `fallback`. */
  mode?: 'page' | 'section';
  /** Rendered in section mode while the feature is unavailable. Default: nothing. */
  fallback?: ReactNode;
  children: ReactNode;
}

/**
 * Mounts `children` only while `feature` is available to this viewer.
 *
 * GA and beta features render at once and never read /config. A hidden
 * feature renders nothing while /config is loading, then the not-found panel
 * (page) or `fallback` (section) unless the server previews it. The children
 * never mount while unavailable, so none of their requests fire.
 *
 * Wrap inside the page's React root, not around an island in `.astro`: an
 * island passed as a slot child still hydrates. UX only; the API answers 404
 * for a hidden feature's routes.
 */
export default function FeatureGate({ feature, mode = 'section', fallback = null, children }: FeatureGateProps) {
  const { available, settled } = useFeatureAvailable(feature);
  if (available) return <>{children}</>;
  if (!settled) return null;
  if (mode === 'page') return <FeatureNotFound />;
  return <>{fallback}</>;
}

function FeatureNotFound() {
  const { t } = useTranslation('pages');
  return (
    <div
      data-testid="feature-gate-not-found"
      className="mx-auto flex max-w-md flex-col items-center gap-4 py-16 text-center"
    >
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">{t('titles.notFound')}</h1>
      <p className="text-sm text-muted-foreground">{t('errorPage.notFoundBody')}</p>
      <a
        href="/"
        className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        {t('errorPage.dashboardLink')}
      </a>
    </div>
  );
}
