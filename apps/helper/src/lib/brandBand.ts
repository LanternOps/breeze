import { contrastRatio, MIN_CONTRAST_RATIO } from '@breeze-brand-contrast';

/*
 * The branded band on Home and Welcome (spec §3, "Style: branded header").
 * The MSP colour fills it only when white or the dark ink reaches the shared
 * contrast threshold on it; otherwise the band keeps the Breeze default
 * (`--ws-band-bg` / `--ws-band-fg` in styles/tokens.css). The maths is the
 * shared module's; this file only picks the ink.
 */

const HEX = /^#[0-9A-Fa-f]{6}$/;
export const BAND_INK_LIGHT = '#FFFFFF';
/** The dark canvas colour (`HELPER_CANVAS_DARK`), used as dark ink. */
export const BAND_INK_DARK = '#191A1F';

export interface BandColors {
  bg: string;
  fg: typeof BAND_INK_LIGHT | typeof BAND_INK_DARK;
}

/** The band colours for `primary`, or null for the default band. */
export function bandColors(primary: string | null | undefined): BandColors | null {
  if (typeof primary !== 'string' || !HEX.test(primary)) return null;
  const onLight = contrastRatio(primary, BAND_INK_LIGHT);
  const onDark = contrastRatio(primary, BAND_INK_DARK);
  const [fg, ratio] = onLight >= onDark ? [BAND_INK_LIGHT, onLight] as const : [BAND_INK_DARK, onDark] as const;
  return ratio >= MIN_CONTRAST_RATIO ? { bg: primary, fg } : null;
}

const BAND_VARS = ['--ws-band-bg', '--ws-band-fg'] as const;

/**
 * Sets the band tokens on `root` from `primary`, or clears them so the
 * stylesheet default applies. Security windows get empty branding, so this
 * clears the tokens for them.
 */
export function applyBandColors(primary: string | null | undefined, root: HTMLElement = document.documentElement): void {
  const band = bandColors(primary);
  if (!band) {
    for (const name of BAND_VARS) root.style.removeProperty(name);
    return;
  }
  root.style.setProperty('--ws-band-bg', band.bg);
  root.style.setProperty('--ws-band-fg', band.fg);
}
