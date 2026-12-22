import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SiteScope } from '@/hooks/useSiteFromHash';

interface SiteScopeChipProps {
  scope: SiteScope;
  onRemove: () => void;
  onRetry: () => void;
  /** False where the list below stays visible while the site is in a problem state: no hint that it is held back. */
  holdsRows?: boolean;
}

const PILL = 'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium';
const NEUTRAL = 'bg-muted';
const PROBLEM = 'border-destructive/40 bg-destructive/10 text-destructive-ink';

/** The site filter a destination's hash names: its state, and the way to drop it. */
export default function SiteScopeChip({ scope, onRemove, onRetry, holdsRows = true }: SiteScopeChipProps) {
  const { t } = useTranslation('common');
  if (scope.status === 'reading' || scope.status === 'none') return null;

  const problem = ['forbidden', 'notFound', 'error', 'mismatch'].includes(scope.status);
  let text: string;
  switch (scope.status) {
    case 'pending':
      text = t('shared.siteScope.loading');
      break;
    case 'resolved':
      text = t('shared.siteScope.label', { name: scope.site.name });
      break;
    case 'forbidden':
      text = t('shared.siteScope.forbidden');
      break;
    case 'notFound':
      text = t('shared.siteScope.notFound');
      break;
    case 'error':
      text = t('shared.siteScope.error');
      break;
    case 'mismatch':
      text = scope.orgName
        ? t('shared.siteScope.mismatch', { site: scope.site.name, orgName: scope.orgName })
        : t('shared.siteScope.mismatchAll', { site: scope.site.name });
      break;
  }

  return (
    <div className="space-y-1">
      <div
        data-testid="site-scope-chip"
        data-status={scope.status}
        role={scope.status === 'pending' ? 'status' : problem ? 'alert' : undefined}
        className={`${PILL} ${problem ? PROBLEM : NEUTRAL}`}
      >
        {text}
        {scope.status === 'error' && (
          <button
            type="button"
            data-testid="site-scope-chip-retry"
            onClick={onRetry}
            className="rounded px-1 underline hover:no-underline"
          >
            {t('actions.retry')}
          </button>
        )}
        <button
          type="button"
          data-testid="site-scope-chip-remove"
          aria-label={t('shared.siteScope.remove')}
          onClick={onRemove}
          className="rounded-full p-0.5 hover:bg-foreground/10"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>
      {problem && holdsRows && (
        <p data-testid="site-scope-chip-no-rows" className="text-xs text-muted-foreground">
          {t('shared.siteScope.noRows')}
        </p>
      )}
    </div>
  );
}
