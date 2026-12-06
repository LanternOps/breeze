import type { CSSProperties } from 'react';

import { useT, useUiContext } from '../i18n/uiContext';
import { bandColors } from '../lib/brandBand';
import { useCardTheme } from '../prompt/theme';
import { usePartnerName, useShellIdentity } from '../shell/identity';
import { greetingName, useOsAccount } from './osAccount';

/**
 * The band's colours as CSS custom properties. The colour is the policy's if
 * set, otherwise the prompt identity's; it is used only when an ink reaches
 * the shared contrast minimum on it (`bandColors`), else the default band
 * applies (a low-contrast policy colour does not fall through to the
 * identity's). Undefined keeps the default band tokens. Forced colours and
 * more-contrast always keep the defaults.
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
  const firstName = greetingName(useOsAccount());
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
