/**
 * Status-pill color roles, built from the app's semantic tokens (success /
 * warning / info / destructive) rather than raw Tailwind palette hues. Shared by
 * the invoice, quote AND contract status pills (imported by invoiceTypes,
 * quoteTypes and the contracts API layer) so the vocabulary can't drift between
 * the sibling surfaces.
 *
 * This lives in `billing/shared/` — not `invoiceTypes.ts` — so non-component
 * layers (e.g. `lib/api/contracts.ts`) can type against `StatusPillRole` without
 * reaching up into an invoice-specific component module (an api→components
 * layering smell).
 *
 * Five roles, not a per-status rainbow: meaning drives the hue (neutral = not
 * sent, info = awaiting the customer, success = won/paid, warning = lapsing,
 * danger = lost/overdue). The text label carries the finer distinction (Sent vs
 * Viewed, Accepted vs Converted), so colour stays scannable.
 *
 * The text is the ink token of its hue (DESIGN.md, "Ink Rule"). `info` has no
 * ink token; its base token is dark enough on a 5% tint. All are measured at
 * 4.5:1 or more in both themes (components/shared/chipContrast.test.ts).
 */
export const STATUS_PILL = {
  neutral: 'border-border bg-muted text-foreground/70 dark:text-muted-foreground',
  info: 'border-info/30 bg-info/5 text-info',
  success: 'border-success/30 bg-success/10 text-success-ink',
  warning: 'border-warning/40 bg-warning/15 text-warning-ink',
  danger: 'border-destructive/40 bg-destructive/10 text-destructive-ink',
} as const;

/** The five semantic pill roles (keys of STATUS_PILL). Consumed by the shared
 *  `<StatusPill role>` and by the per-domain status→role maps in
 *  invoiceTypes / quoteTypes / contracts. */
export type StatusPillRole = keyof typeof STATUS_PILL;
