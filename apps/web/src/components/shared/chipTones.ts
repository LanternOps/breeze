import { NEUTRAL_CHIP_TEXT } from '../tickets/ticketConfig';

/**
 * The colours of a chip: a 15% tint, a 30% border and the ink token of its
 * meaning (DESIGN.md, "Ink Rule"), readable in light and dark mode
 * (chipContrast.test.ts). A category that is not a state (operating system,
 * script language, trigger) is neutral.
 */
export const CHIP_TONE = {
  success: 'border-success/30 bg-success/15 text-success-ink',
  warning: 'border-warning/30 bg-warning/15 text-warning-ink',
  danger: 'border-destructive/30 bg-destructive/15 text-destructive-ink',
  info: 'border-primary/30 bg-primary/15 text-primary-ink',
  neutral: `border-border bg-muted ${NEUTRAL_CHIP_TEXT}`,
} as const;

/**
 * Severity is an ordered scale, not a state, so its steps keep their own hues,
 * each with a foreground that is readable on its tint in both modes.
 */
export const SEVERITY_CHIP = {
  critical: 'border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300',
  high: 'border-orange-500/40 bg-orange-500/15 text-orange-800 dark:text-orange-300',
  medium: 'border-yellow-500/50 bg-yellow-500/15 text-yellow-800 dark:text-yellow-300',
  low: 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300',
  info: CHIP_TONE.neutral,
} as const;
