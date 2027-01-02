/** Props shared by the table and card renderings of one list page. */
import type { ReactNode } from 'react';
import type { ListQueryState } from './types';
import type { PageSelectionState } from './useListSelection';

export type ListSort = NonNullable<ListQueryState['sort']>;

/** The mark of a ticked card: a phone card, or a card of the grid. */
export const TICKED_CARD_CLASS = 'ring-2 ring-primary/40';

/**
 * The shade of a head row (`bg-muted/40` over a card) for its cell that stays in view while the table
 * scrolls: the same colour, but opaque, so that the text below does not shine through.
 */
export const STICKY_HEAD_SHADE = 'bg-[color-mix(in_srgb,var(--color-muted)_40%,var(--color-card))]';

/**
 * The row whose record is open. Quiet text on the tint would be too pale in the light theme, so it takes the ink of the row.
 * `opaque` is the same tint for what lies over other content: a card, the cell of the row menu.
 */
export const CURRENT_ROW = {
  tint: 'bg-primary/10 hover:bg-primary/15',
  opaque: 'bg-card bg-linear-to-r from-primary/10 to-primary/10',
  ink: '[--muted-foreground:var(--foreground)]',
} as const;

/** What a list's own body (`renderBody`) needs to draw the selection. */
export interface BodyRowSelection<Row> {
  /** The row's checkbox. */
  box(row: Row): ReactNode;
  isTicked(row: Row): boolean;
}

/** What a rendering needs from the list's selection to draw and toggle checkboxes. */
export interface ListRowSelection<Row> {
  isSelected(id: string): boolean;
  /** Why a row cannot be ticked, or null when it can. */
  selectableReason(row: Row): string | null;
  onToggleRow(row: Row, shiftKey: boolean): void;
  pageState: PageSelectionState;
  onTogglePage(): void;
  /** What that box is called where it is not "Select all on this page". */
  pageLabel?: string;
  /** Why the box for the whole page is off: no row drawn can be ticked. Null or absent: one can. */
  pageReason?: string | null;
  /** The row's name, for "Select <name>". */
  rowLabel(row: Row): string;
}
