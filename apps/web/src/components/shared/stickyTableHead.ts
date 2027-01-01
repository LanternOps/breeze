/**
 * A table head that stays in place while its rows scroll. It looks like the
 * usual `bg-muted/40` band but is opaque: the band lies on the surface's own
 * colour, so scrolled rows are not read through it. `z-10` keeps it over
 * positioned cells of the body. Guard: no-see-through-sticky-header.test.ts.
 */
export const STICKY_TABLE_HEAD = 'sticky top-0 z-10 bg-card bg-linear-to-r from-muted/40 to-muted/40';

/** The same, for a table that stands on the page background and not on a card. */
export const STICKY_TABLE_HEAD_ON_PAGE = 'sticky top-0 z-10 bg-background bg-linear-to-r from-muted/40 to-muted/40';
