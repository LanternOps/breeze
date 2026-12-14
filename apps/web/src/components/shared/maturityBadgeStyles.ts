// Class strings for the Beta label, shared by the React badge, its Astro twin
// and the deprecated AlphaBadge shim so the three can never drift apart.

/** Inline chip: the DESIGN.md status-chip recipe in the warning role. */
export const MATURITY_BADGE_CLASS =
  'inline-flex items-center rounded-md border border-warning/30 bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-ink';

/** Full-width notice container (the chip sits inside it, beside the text). */
export const MATURITY_BANNER_CLASS =
  'flex items-start gap-3 rounded-lg border border-warning/30 bg-warning/5 px-4 py-3';

/** Chip inside the banner: keeps the chip from shrinking beside long text. */
export const MATURITY_BANNER_CHIP_CLASS = `${MATURITY_BADGE_CLASS} mt-0.5 shrink-0`;

export const MATURITY_BANNER_TEXT_CLASS = 'text-sm leading-relaxed text-muted-foreground';

/**
 * Outline tag for nav rows, tabs and rails. `currentColor` keeps it legible on
 * an active (primary) row; the recipe matches the sidebar's existing nav tag.
 */
export const MATURITY_TAG_CLASS =
  'shrink-0 rounded border border-current px-1.5 chart-legend-xs font-medium opacity-80';
