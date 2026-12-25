import { CHIP_TONE, SEVERITY_CHIP } from '../shared/chipTones';

/**
 * The colours of every chip on the patches pages: a tint with the ink token of
 * its meaning (DESIGN.md, "Ink Rule"), readable in light and dark mode
 * (patchChipContrast.test.ts).
 */
export const PATCH_CHIP = {
  good: CHIP_TONE.success,
  warn: CHIP_TONE.warning,
  bad: CHIP_TONE.danger,
  info: CHIP_TONE.info,
  late: 'border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  neutral: CHIP_TONE.neutral,
} as const;

/**
 * Severity is a domain-ordered scale (Critical > Important > Moderate > Low),
 * not a status, so its steps keep their own hues. Each has a foreground that
 * clears 4.5:1 on its tint in both modes.
 */
export const PATCH_SEVERITY_CHIP = {
  critical: SEVERITY_CHIP.critical,
  important: SEVERITY_CHIP.high,
  moderate: SEVERITY_CHIP.medium,
  low: SEVERITY_CHIP.low,
  unrated: PATCH_CHIP.neutral,
} as const;
