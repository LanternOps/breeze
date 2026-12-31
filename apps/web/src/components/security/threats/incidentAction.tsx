// Placeholder: a later part (W13 of #15677) fills this file.
import type { ReactNode } from 'react';
import type { FindingRow } from '@breeze/shared';
import type { ObjectAction } from '../../shared/list/types';

export interface IncidentActionOptions {
  /** The finding of a key, also of a ticked row whose page is gone. */
  rowOf(key: string): FindingRow | undefined;
  /** An incident was created, or there is one already: the list is read again. */
  onChanged(): void;
}

export interface IncidentAction {
  actions: ObjectAction<FindingRow, string>[];
  /** The open question; the page draws it once. */
  dialog: ReactNode;
  /** The incident of the finding that the viewer may open; null also while `row.hasIncident` says there is one. */
  incidentOf(row: FindingRow): { id: string } | null;
}

/** "Create incident" on a row. This version offers nothing and knows only the incident that the row came with. */
export function useIncidentAction(_options: IncidentActionOptions): IncidentAction {
  return { actions: [], dialog: null, incidentOf: (row) => row.incident };
}
