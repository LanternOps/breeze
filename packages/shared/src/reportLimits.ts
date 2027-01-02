import type { ReportType } from './reportTypes';

/**
 * Size limits of the software report, which has one row per installed title and
 * device. The API and the web read them from here (#14914).
 */

/** Rows up to which a PDF is made. Above it the CSV or Excel file is the download. */
export const SOFTWARE_REPORT_PDF_MAX_ROWS = 4_000;

/** Rows up to which the report is generated at all. */
export const SOFTWARE_REPORT_MAX_ROWS = 300_000;

/** Decided from the row count alone, so a caller can ask before it builds anything. */
export function reportTooLargeForPdf(reportType: ReportType | (string & {}), rowCount: number): boolean {
  return reportType === 'software_inventory' && rowCount > SOFTWARE_REPORT_PDF_MAX_ROWS;
}

/** Response header of a run download that answers in another format than the report's own. */
export const REPORT_NOTE_HEADER = 'X-Breeze-Report-Note';
export const REPORT_NOTE_PDF_TOO_LARGE = 'pdf_too_large';
