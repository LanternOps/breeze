import type { CSSProperties } from 'react';

import { useT, useUiContext } from '../i18n/uiContext';
import { bandColors } from '../lib/brandBand';
import { useCardTheme } from '../prompt/theme';
import { usePartnerName, useShellIdentity } from '../shell/identity';
import { useOsAccount } from './osAccount';

/**
 * The band's colours as CSS custom properties: the policy colour, else the
 * prompt identity's (spec §3 "Which name goes where"), each only when an ink
 * reaches 4.5 on it (`bandColors`). Undefined keeps the default band tokens.
 * Forced colours and more-contrast always keep the defaults.
 */
export function useBandStyle(): CSSProperties | undefined {
  const policy = useUiContext().branding.primaryColor;
  const identity = useShellIdentity().identity?.primaryColor;
  const theme = useCardTheme();
  if (theme === 'forced' || theme === 'more') return undefined;
  const band = bandColors(policy ?? identity);
  return band ? ({ '--ws-band-bg': band.bg, '--ws-band-fg': band.fg } as CSSProperties) : undefined;
}

/** The greeting and the "who looks after this computer" line under Home's title row. */
export function HomeBand() {
  const t = useT();
  const { firstName } = useOsAccount();
  const partner = usePartnerName();
  return (
    <div className="ws-band-body" data-testid="home-band">
      <p className="ws-band-greeting">
        {firstName ? t('home.greetingNamed', { firstName }) : t('home.greeting')}
      </p>
      <p className="ws-band-sub">
        {partner ? t('home.partnerLine', { partnerName: partner }) : t('home.partnerLineGeneric')}
      </p>
    </div>
  );
}
