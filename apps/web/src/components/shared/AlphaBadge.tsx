import { cn } from '../../lib/utils';
import { useTranslation } from 'react-i18next';
import {
  MATURITY_BADGE_CLASS,
  MATURITY_BANNER_CHIP_CLASS,
  MATURITY_BANNER_CLASS,
  MATURITY_BANNER_TEXT_CLASS,
} from './maturityBadgeStyles';

type AlphaBadgeProps = {
  /** Short label shown in the badge. Default: the Beta label. */
  label?: string;
  /** Optional disclaimer text shown below or beside the badge */
  disclaimer?: string;
  /** Render as inline badge (default) or full-width banner */
  variant?: 'badge' | 'banner';
  className?: string;
};

/**
 * Deprecated: use `<MaturityBadge feature>` (`shared/MaturityBadge.tsx`); kept
 * until the keyless callers are resolved. Renders the Beta label with the
 * MaturityBadge styles and keeps each caller's own disclaimer text.
 */
export default function AlphaBadge({
  label,
  disclaimer,
  variant = 'badge',
  className,
}: AlphaBadgeProps) {
  const { t } = useTranslation('pages');
  const resolvedLabel = label ?? t('maturity.beta');
  const resolvedDisclaimer = disclaimer ?? t('maturity.betaDisclaimer');
  if (variant === 'banner') {
    return (
      <div data-testid="alpha-badge-shim" data-variant="banner" className={cn(MATURITY_BANNER_CLASS, className)}>
        <span className={MATURITY_BANNER_CHIP_CLASS}>{resolvedLabel}</span>
        <p className={MATURITY_BANNER_TEXT_CLASS}>{resolvedDisclaimer}</p>
      </div>
    );
  }

  return (
    <span
      data-testid="alpha-badge-shim"
      data-variant="badge"
      className={cn(MATURITY_BADGE_CLASS, className)}
      title={resolvedDisclaimer}
    >
      {resolvedLabel}
    </span>
  );
}
