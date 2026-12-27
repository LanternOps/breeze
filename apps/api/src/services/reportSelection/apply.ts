import { REPORT_ROW_FIELDS } from '@breeze/shared';
import type { ReportSelection, ReportSelectionType } from '@breeze/shared';
import type { ReportResult } from '../reportGenerationService';
import { assertPublishedKeys, compileReportFilter } from './evaluate';

type Row = Record<string, unknown>;

/** Rows walked before other work gets a turn: one report can hold 300,000. */
export const REPORT_SELECTION_BLOCK_ROWS = 5_000;

async function eachRow(rows: readonly Row[], visit: (row: Row) => void): Promise<void> {
  for (let start = 0; start < rows.length; start += REPORT_SELECTION_BLOCK_ROWS) {
    if (start > 0) await new Promise<void>((resume) => { setImmediate(resume); });
    for (const row of rows.slice(start, start + REPORT_SELECTION_BLOCK_ROWS)) visit(row);
  }
}

/**
 * The summary of the rows that are left, in the shape of the type's generator.
 * Compliance leaves its rate out: a rate of a part of the devices reads as the
 * rate of all of them. The other three types have no summary.
 */
function summaryCounter(type: ReportSelectionType): { count(row: Row): void; summary(): Record<string, number> | undefined } {
  switch (type) {
    case 'alert_summary': {
      const bySeverity: Record<string, number> = {};
      return {
        count: ({ severity }) => { bySeverity[String(severity)] = (bySeverity[String(severity)] ?? 0) + 1; },
        summary: () => bySeverity,
      };
    }
    case 'compliance': {
      let total = 0;
      let compliant = 0;
      return {
        count: ({ isCompliant }) => { total += 1; if (isCompliant === true) compliant += 1; },
        summary: () => ({ totalDevices: total, compliantDevices: compliant, nonCompliantDevices: total - compliant }),
      };
    }
    case 'device_inventory':
    case 'software_inventory':
    case 'performance':
      return { count: () => {}, summary: () => undefined };
  }
}

/**
 * Applies a report's own filter and column choice to its finished rows: filter,
 * count, count the summary again, pick columns. So a filter may name a column
 * that is not shown. The rows come from the generator, which has already kept
 * them to the report's scope; nothing here can add one.
 *
 * `selection` is one that `parseReportSelection` returned. What cannot be
 * applied throws, also when the report has no rows.
 */
export async function applyReportSelection(
  result: ReportResult, type: ReportSelectionType, selection: ReportSelection, now: Date,
): Promise<ReportResult & { rowCountBeforeFilter: number }> {
  const fields = REPORT_ROW_FIELDS[type];
  const { filter, columns } = selection;
  // A damaged choice is not an absent one: that would read as "no filter".
  if (filter === undefined && columns === undefined) {
    throw new Error('This report selection cannot be applied: it holds neither a filter nor columns.');
  }
  const matches = filter !== undefined && compileReportFilter(filter, fields, now);
  if (columns !== undefined) {
    if (columns.length === 0) throw new Error('This report selection cannot be applied: it names no column.');
    const unknown = columns.find((key) => !fields.some((field) => field.key === key));
    if (unknown !== undefined) throw new Error(`This report selection cannot be applied: the report has no column ${unknown}.`);
  }
  if (!result.rows) throw new Error('This report selection cannot be applied: the report has no rows.');

  const given = result.rows as Row[];
  const applied = { ...result, rowCountBeforeFilter: given.length };
  let rows = given;

  if (matches) {
    const kept: Row[] = [];
    const counter = summaryCounter(type);
    await eachRow(given, (row) => {
      if (!matches(row)) return;
      kept.push(row);
      counter.count(row);
    });
    rows = kept;
    applied.rowCount = kept.length;
    const summary = counter.summary();
    // Never the summary of rows that are no longer there.
    if (summary) applied.summary = summary;
    else delete applied.summary;
  }

  if (columns) {
    const picked: Row[] = [];
    await eachRow(rows, (row) => {
      if (!matches) assertPublishedKeys(row, fields);
      picked.push(Object.fromEntries(columns.map((key) => [key, row[key]])));
    });
    rows = picked;
  }

  return { ...applied, rows };
}
