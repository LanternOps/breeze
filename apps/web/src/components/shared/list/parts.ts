/** Props shared by the table and card renderings of one list page. */

export interface ListSort {
  key: string;
  dir: 'asc' | 'desc';
}

/** What a rendering needs from the list's selection to draw and toggle checkboxes. */
export interface ListRowSelection<Row> {
  isSelected(id: string): boolean;
  /** Why a row cannot be ticked, or null when it can. */
  selectableReason(row: Row): string | null;
  onToggleRow(row: Row, shiftKey: boolean): void;
  pageState: 'none' | 'some' | 'all';
  onTogglePage(): void;
  /** The row's name, for "Select <name>". */
  rowLabel(row: Row): string;
}
