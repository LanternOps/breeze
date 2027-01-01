// Placeholder: a later part (W12 of #15677) fills this file.
import type { ReactNode } from 'react';
import type { FindingActionName, FindingRow } from '@breeze/shared';
import type { ObjectAction } from '../../shared/list/types';

export interface FindingActionsOptions {
  /** The finding of a key, also of a ticked row whose page is gone. */
  rowOf(key: string): FindingRow | undefined;
  /** Something was sent: the list is read again. */
  onChanged(): void;
}

export interface FindingActions {
  actions: ObjectAction<FindingRow, string>[];
  /** The open question; the page draws it once. */
  dialog: ReactNode;
  /** The action that was sent for the finding and has not changed its state yet. */
  pendingOf(key: string): FindingActionName | null;
}

/** The actions of the rows and the bulk bar. This version has none. */
export function useFindingActions(_options: FindingActionsOptions): FindingActions {
  return { actions: [], dialog: null, pendingOf: () => null };
}
