import type { PostureSummary, ExecutiveSummary, OrgNarrativeReportSummary, FleetDesignReportSummary,
  EndpointManagementSummary,
  VulnerabilityManagementSummary,
  IdentityAccessSummary,
  TicketSlaSummary,
  TechnicianTimeSummary,
  AiUsageByClientSummary,
  ArAgingSummary,
  MrrRenewalsSummary,
  QuoteWinRateSummary,
  ClientProfitabilitySummary,
  TicketSlaPerformanceSummary,
} from '@breeze/shared';
import { isTicketSlaPerformanceSummary, reportTooLargeForPdf, rowsToXlsx, sheetsToXlsx, ticketSlaPerformanceSheets, XLSX_MIME_TYPE } from '@breeze/shared';
import { escapeCsvCell, escapeTsvCell, neutralizeSpreadsheetFormula, rowsToCsv } from '@/lib/csvExport';
import { downloadBlob } from '@/lib/downloadBlob';
import { fileDay, orgFilename } from '@/lib/downloadFilename';
import { i18n } from '@/lib/i18n';
import { sanitizeImageSrc } from '@/lib/safeImageSrc';
import { fetchWithAuth } from '../../stores/auth';
import { buildReportPdf, parseHexColor, partnerReportConventions, type BuildOpts, type ReportBranding } from '@breeze/shared/reportPdf';

// Re-export the shared CSV + download helpers so existing importers of these
// names from './reportExport' keep working; the canonical definitions now live
// in lib/csvExport and lib/downloadBlob (both jsPDF-free, so a non-report
// exporter such as the quote order breakdown doesn't bundle a PDF library).
export { escapeCsvCell, escapeTsvCell, neutralizeSpreadsheetFormula, downloadBlob };
// PostureSummary is single-sourced in @breeze/shared (also consumed by the API
// generator that produces it); re-export so existing local importers still work.
export type { PostureSummary } from '@breeze/shared';

/** Return the browser's IANA timezone string. */
export function getBrowserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The device groups a report is limited to, as its generated data carries them. */
export type ReportDeviceGroups = BuildOpts['deviceGroups'];

/**
 * Export report rows as CSV, Excel (.xlsx workbook), or PDF.
 *
 * Throws if rows is empty for CSV/Excel formats. When `summary` is supplied for
 * the security_compliance_posture report, the PDF leads with a posture scorecard
 * before the per-device table; for ai_org_narrative it renders the stored
 * narrative instead of a table. PDFs are branded with the partner's uploaded
 * logo when available (fetched here unless `branding` is supplied by the caller).
 *
 * Resolves to the format it saved: a PDF of a software report above the row
 * limit is saved as CSV instead, and the caller tells the user.
 */
export async function exportReport(
  rows: unknown[],
  opts: {
    format: 'csv' | 'pdf' | 'excel';
    reportType: string;
    timezone: string;
    /** When the data was made, for a stored run: the PDF prints it and the file
     *  name carries its day, in `timezone`. Now, when absent. */
    generatedAt?: string | null;
    /** The organization the report is of; the file name starts with it. Absent when it covers several. */
    orgName?: string | null;
    /** Stored run snapshot consumed by the designed cover/body renderers
     * (posture scorecard, executive summary, AI org narrative, Fleet
     * Design); the generic table path ignores it. */
    // #5784 W03: widened so the staff/browser export path passes the DESIGNED
    // summary through to buildReportPdf's endpoint-management arm. Without it
    // the summary is dropped and the PDF silently degrades to the generic
    // row table.
    // #5784 W06. Further widened so the same path passes the DESIGNED identity
    // summary — and its caveats — through to buildReportPdf's identity arm. A
    // summary that does not typecheck here gets dropped at the call site, and
    // the PDF silently falls through to the generic renderer, keeping the
    // sign-in rows while losing every limit printed alongside them.
    // #3198 W03: further widened for the three business report types (ticket
    // SLA attainment, technician time & billability, AR aging) — see
    // reportExport.business.test.tsx.
    summary?: PostureSummary | ExecutiveSummary | OrgNarrativeReportSummary | FleetDesignReportSummary | EndpointManagementSummary | VulnerabilityManagementSummary | IdentityAccessSummary
      | TicketSlaSummary | TechnicianTimeSummary | ArAgingSummary | AiUsageByClientSummary | MrrRenewalsSummary | QuoteWinRateSummary
      | ClientProfitabilitySummary | TicketSlaPerformanceSummary;
    /** Slim baseline from the previous completed run (report_runs.result.previous),
     * used to draw the scorecard trend chip; ignored by non-cover report types. */
    previous?: { generatedAt?: string | null; summary?: unknown };
    /** Pre-resolved partner branding; loaded automatically for PDFs when omitted. */
    branding?: ReportBranding;
    /** Branding the API resolved for the run's org; used only when the
     *  partner branding cannot be loaded here (org-scoped users). */
    serverBranding?: ReportBranding;
    /** The device groups the report is limited to; every format names them. */
    deviceGroups?: ReportDeviceGroups;
  }
): Promise<'csv' | 'pdf' | 'excel'> {
  const { reportType, timezone, summary, previous, deviceGroups } = opts;
  const groupsLine = deviceGroups && deviceGroups.length > 0
    ? i18n.t('reports:reports.reportExport.deviceGroups', { names: deviceGroups.map((group) => group.name).join(', ') })
    : null;
  const format = opts.format === 'pdf' && reportTooLargeForPdf(reportType, rows.length) ? 'csv' : opts.format;
  const madeAt = opts.generatedAt ? new Date(opts.generatedAt) : new Date();
  const generatedAt = Number.isNaN(madeAt.getTime()) ? new Date() : madeAt;
  const baseFilename = orgFilename(opts.orgName, `${reportType}-report-${fileDay(generatedAt, timezone)}`);

  if (format === 'csv') {
    if (rows.length === 0) throw new Error(i18n.t('reports:reports.reportExport.noData'));
    const csvContent = rowsToCsv(rows, { notes: groupsLine ? [groupsLine] : [] });
    downloadBlob(new Blob([csvContent], { type: 'text/csv;charset=utf-8;' }), `${baseFilename}.csv`);
    return format;
  }

  if (format === 'excel') {
    if (rows.length === 0) throw new Error(i18n.t('reports:reports.reportExport.noData'));
    // #9956: a real workbook (was TSV text saved as .xls). Throws
    // XlsxLimitError past Excel's worksheet limits; callers surface the message.
    let workbook: Uint8Array<ArrayBuffer>;
    if (reportType === 'ticket_sla_performance') {
      // A priorities-only workbook would read as complete while every breach is missing.
      if (!isTicketSlaPerformanceSummary(summary)) {
        throw new Error(i18n.t('reports:reports.reportExport.slaSummaryUnreadable'));
      }
      // Shared with the API's stored-run download (#11277) so the two cannot drift.
      workbook = sheetsToXlsx(ticketSlaPerformanceSheets(rows, summary));
    } else {
      workbook = rowsToXlsx(rows, { headLines: groupsLine ? [groupsLine] : [] });
    }
    downloadBlob(new Blob([workbook], { type: XLSX_MIME_TYPE }), `${baseFilename}.xlsx`);
    return format;
  }

  if (format !== 'pdf') {
    throw new Error(`Unsupported report format: ${format}`);
  }

  // PDF — branded scorecard cover (posture) or branded generic table. The
  // renderer prints the generation instant in the partner's date format with
  // its timezone, the same on every report path (#12048).
  // Org-scoped staff cannot read /orgs/partners/me, so the partner load comes
  // back unbranded for them; the server-resolved branding that rode along with
  // the run download fills in (#12048). Partner-scoped staff keep the richer
  // browser path (it re-encodes non-PNG logos the server cannot embed).
  let branding = opts.branding;
  if (!branding) {
    branding = await loadPartnerBranding();
    if (!branding.name && opts.serverBranding) branding = opts.serverBranding;
  }
  const doc = buildReportPdf(rows, { reportType, generatedAt, timezone, summary, previous, branding, deviceGroups });
  downloadBlob(doc.output('blob'), `${baseFilename}.pdf`);
  return format;
}

/**
 * Load a same-origin/CORS-enabled image and re-encode it as a PNG data URL so
 * jsPDF can embed it. Returns the data URL plus intrinsic aspect ratio, or null
 * on any failure (missing, blocked by CORS, decode error) so the caller falls
 * back to the Breeze vector mark.
 */
function loadImageAsPng(url: string): Promise<{ dataUrl: string; aspect: number } | null> {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve(null);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx || !canvas.width || !canvas.height) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0);
        resolve({ dataUrl: canvas.toDataURL('image/png'), aspect: canvas.width / canvas.height });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/**
 * Fetch the current partner's branding (name + uploaded logo) for report
 * headers. Never throws — any failure yields an unbranded result so export
 * still succeeds with the Breeze fallback mark.
 */
export async function loadPartnerBranding(): Promise<ReportBranding> {
  const empty: ReportBranding = { name: null, logoDataUrl: null, logoAspect: null };
  try {
    const res = await fetchWithAuth('/orgs/partners/me');
    if (!res.ok) return empty;
    const data = (await res.json()) as {
      name?: string;
      documentPageSize?: unknown;
      settings?: { branding?: { logoUrl?: string; primaryColor?: string; secondaryColor?: string }; contact?: { name?: string; email?: string } };
    };
    const name = data.name ?? null;
    const colors = {
      primaryColor: parseHexColor(data.settings?.branding?.primaryColor) ? data.settings!.branding!.primaryColor! : null,
      accentColor: parseHexColor(data.settings?.branding?.secondaryColor) ? data.settings!.branding!.secondaryColor! : null,
      contactEmail: data.settings?.contact?.email?.trim() || null,
      contactName: data.settings?.contact?.name?.trim() || null,
      // #12048: page size, date order and hour cycle, mapped exactly as the
      // server-rendered paths map them.
      ...partnerReportConventions({ documentPageSize: data.documentPageSize, settings: data.settings }),
    };
    const safeLogoUrl = sanitizeImageSrc(data.settings?.branding?.logoUrl ?? null);
    if (!safeLogoUrl) return { name, logoDataUrl: null, logoAspect: null, ...colors };
    const loaded = await loadImageAsPng(safeLogoUrl);
    return { name, logoDataUrl: loaded?.dataUrl ?? null, logoAspect: loaded?.aspect ?? null, ...colors };
  } catch {
    return empty;
  }
}
