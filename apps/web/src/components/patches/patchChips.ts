import { NEUTRAL_CHIP_TEXT } from '../tickets/ticketConfig';

/**
 * The colours of every chip on the patches pages: a tint with the ink token of
 * its meaning (DESIGN.md, "Ink Rule"), readable in light and dark mode
 * (patchChipContrast.test.ts).
 */
export const PATCH_CHIP = {
  good: 'border-success/30 bg-success/15 text-success-ink',
  warn: 'border-warning/30 bg-warning/15 text-warning-ink',
  bad: 'border-destructive/30 bg-destructive/15 text-destructive-ink',
  info: 'border-primary/30 bg-primary/15 text-primary-ink',
  late: 'border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  neutral: `border-border bg-muted ${NEUTRAL_CHIP_TEXT}`,
} as const;

/**
 * Severity is a domain-ordered scale (Critical > Important > Moderate > Low),
 * not a status, so its steps keep their own hues. Each has a foreground that
 * clears 4.5:1 on its tint in both modes.
 */
export const PATCH_SEVERITY_CHIP = {
  critical: 'border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300',
  important: 'border-orange-500/40 bg-orange-500/15 text-orange-800 dark:text-orange-300',
  moderate: 'border-yellow-500/50 bg-yellow-500/15 text-yellow-800 dark:text-yellow-300',
  low: 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300',
  unrated: PATCH_CHIP.neutral,
} as const;
