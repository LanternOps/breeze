import { useTranslation } from 'react-i18next';
import { featureLabel, type FeatureKey } from '@breeze/shared';
import { cn } from '../../lib/utils';
import { usePreviewFeatures } from '../../lib/featureMaturity';
import {
  MATURITY_BADGE_CLASS,
  MATURITY_BANNER_CHIP_CLASS,
  MATURITY_BANNER_CLASS,
  MATURITY_BANNER_TEXT_CLASS,
  MATURITY_NAV_TAG_CLASS,
  MATURITY_TAG_CLASS,
} from './maturityBadgeStyles';

export interface MaturityBadgeProps {
  /** Feature maturity registry key (`@breeze/shared` FEATURE_MATURITY). */
  feature: FeatureKey;
  /** badge: inline chip (title = disclaimer). banner: full-width notice. tag: outline tag for tabs. nav: plain text in the menu. */
  variant?: 'badge' | 'banner' | 'tag' | 'nav';
  /** Feature-specific limitation text. Default: the generic Beta disclaimer. */
  disclaimer?: string;
  /** tag and nav: render the screen-reader " (Beta)" without the visible tag (icon rail). */
  iconRail?: boolean;
  className?: string;
}

/**
 * The one maturity label. Renders "Beta" for a beta feature and for a hidden
 * feature the server previews; renders nothing for a hidden feature that is
 * not previewed. Never hand-write a Beta/Alpha/Preview chip: use this.
 */
export default function MaturityBadge({
  feature,
  variant = 'badge',
  disclaimer,
  iconRail = false,
  className,
}: MaturityBadgeProps) {
  const { t } = useTranslation('pages');
  const previewed = usePreviewFeatures();
  if (featureLabel(feature, previewed) === null) return null;

  const label = t('maturity.beta');
  const testId = `maturity-badge-${feature}`;

  if (variant === 'tag' || variant === 'nav') {
    // The visible tag is decorative; the sr-only suffix gives the enclosing
    // link or tab an accessible name such as "PAM (Beta)".
    return (
      <span data-testid={testId} data-variant={variant} className={cn('contents', className)}>
        {!iconRail && (
          <span aria-hidden="true" className={variant === 'nav' ? MATURITY_NAV_TAG_CLASS : MATURITY_TAG_CLASS}>
            {label}
          </span>
        )}
        <span className="sr-only">{` (${label})`}</span>
      </span>
    );
  }

  const text = disclaimer ?? t('maturity.betaDisclaimer');

  if (variant === 'banner') {
    return (
      <div data-testid={testId} data-variant="banner" className={cn(MATURITY_BANNER_CLASS, className)}>
        <span className={MATURITY_BANNER_CHIP_CLASS}>{label}</span>
        <p className={MATURITY_BANNER_TEXT_CLASS}>{text}</p>
      </div>
    );
  }

  return (
    <span data-testid={testId} data-variant="badge" className={cn(MATURITY_BADGE_CLASS, className)} title={text}>
      {label}
    </span>
  );
}
