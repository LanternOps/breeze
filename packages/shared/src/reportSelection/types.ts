import type { ReportType } from '../reportTypes';
import type { FilterConditionGroup, FilterFieldDefinition } from '../types/filters';

/** The report types whose rows a stored `config.selection` may filter and whose columns it may pick. */
export const REPORT_SELECTION_TYPES = [
  'device_inventory', 'software_inventory', 'alert_summary', 'compliance', 'performance',
] as const satisfies readonly ReportType[];

export type ReportSelectionType = (typeof REPORT_SELECTION_TYPES)[number];

export function isReportSelectionType(type: string): type is ReportSelectionType {
  return (REPORT_SELECTION_TYPES as readonly string[]).includes(type);
}

/** `config.selection`. Absent: every row and every column. */
export interface ReportSelection {
  version: 1;
  filter?: FilterConditionGroup;
  /** Column keys in the order of the report. Absent: all columns. */
  columns?: string[];
}

/** One column of a report's rows. `label` is the English label documents use; the web translates by key. */
export interface ReportRowField
  extends Pick<FilterFieldDefinition, 'key' | 'label' | 'type' | 'operators' | 'enumValues'> {
  /** False: can be a column, is not offered as a filter. */
  filterable: boolean;
}
