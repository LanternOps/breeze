/**
 * Colours of the action badge in the Audit Trail. What was done is a category,
 * not a state, so every action code draws the same neutral chip (DESIGN.md,
 * "Status-Is-Status Rule"); the result chip carries the state. The label reads
 * from the foreground because `text-muted-foreground` on `bg-muted` is under
 * 4.5:1 in light mode.
 */
export const ACTION_BADGE_CLASS = 'border-border bg-muted text-foreground/70';
