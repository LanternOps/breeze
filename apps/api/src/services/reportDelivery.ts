/**
 * Report email delivery (#4248 W03).
 *
 * `emailReportRun` and `emailReportFailure` were moved here VERBATIM from
 * `jobs/reportScheduleWorker.ts` so the weekly AI org narrative (which the
 * report worker deliberately never executes -- see WORKER_EXCLUDED_REPORT_TYPES)
 * can reuse the exact same rendering from its own delivery path. Their
 * rendering is pinned by `reportDelivery.snapshot.test.ts`, taken before the
 * move: any change to what they produce must be a deliberate snapshot update.
 *
 * Shape to keep in mind downstream: both take EMAIL ADDRESS STRINGS (not user
 * ids) and IDENTIFIERS THE CALLER ALREADY RESOLVED (`partnerId`), build
 * in-memory PDF/CSV buffers, and touch no db handle. That last property is why
 * `partnerId` is a parameter rather than a lookup: the partner-lane sender
 * (spec §8.2) needs it, and this module must not grow a query to get it.
 */

import { getEmailService } from './email';
import { captureException } from './sentry';
import { renderLayout, renderButton, renderParagraph, escapeHtml } from './emailLayout';
import { reportDeviceGroupNotes, reportTooLargeForPdf, rowsToCsv } from '@breeze/shared';
import type { PostureSummary, ExecutiveSummary } from '@breeze/shared';
import { buildReportPdf, reportDeviceGroupLine, resolveReportLocale, type ReportBranding } from '@breeze/shared/reportPdf';
import type { ReportResult } from './reportGenerationService';
import type { ReportDeviceGroupRef } from './reportDeviceGroups';

import type { ReportDeliveryStatus } from '../db/schema/reports';
import { imageBytesFromDataUrl, withPngDecodeSlot } from './pngDecodeLimits';

export type { ReportDeliveryStatus } from '../db/schema/reports';

/** What happened to a scheduled run's one `sendEmail` hand-off. */
export type ScheduledSendOutcome = 'sent' | 'failed' | 'not_attempted';

/**
 * A scheduled run's `report_runs.delivery_status` (multi-org report series W01,
 * spec §3.2 / §3.5). Pure — the worker passes what it resolved and the outcome
 * of its single send (`emailReportRun` sends ONE message to every recipient,
 * so there is no per-recipient outcome to aggregate):
 *
 *  - `no_recipients`: nothing deliverable resolved (customer and CC both
 *    empty). Nothing was sent.
 *  - `failed`: there were recipients, but the message did not leave — the
 *    transport threw, or no email service is configured.
 *  - `partial`: sent, but at least one CONFIGURED recipient was dropped (a
 *    contact with no or an invalid email, an invalid address, the 50 cap).
 *  - `sent`: sent to everyone configured. (A W02 series child with CC but
 *    no customer recipient is still `sent`, spec §3.5; its
 *    `recipient_count = 0` says so. A non-series report has no CC.)
 *
 * Never returns `not_scheduled` — that is the manual generate route's value.
 */
export function scheduledDeliveryStatus(args: {
  deliverable: number;
  dropped: number;
  send: ScheduledSendOutcome;
}): Exclude<ReportDeliveryStatus, 'not_scheduled'> {
  if (args.deliverable === 0) return 'no_recipients';
  if (args.send !== 'sent') return 'failed';
  return args.dropped > 0 ? 'partial' : 'sent';
}

// Attachments above this size are dropped in favour of the in-app link.
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/**
 * Tells recipients their scheduled report did not arrive. Without this a failed
 * occurrence is silent end-to-end: the job is not retried again after its final
 * attempt, `lastGeneratedAt` has already moved past the occurrence, and the only
 * record is a `failed` report_runs row nobody is watching.
 *
 * Deliberately omits the underlying error: it reaches customer inboxes, and the
 * raw message can carry Zod issue arrays or PG schema details. Operators get the
 * real message on the run row and in Sentry. `reason` is only for a text written
 * for the reader (`ReportTooManyRowsError`), never for an arbitrary message.
 */
export async function emailReportFailure(opts: {
  reportName: string;
  recipients: string[];
  reason?: string;
}): Promise<void> {
  const email = getEmailService();
  if (!email) {
    console.warn('[ReportScheduleWorker] Email service not configured; cannot notify failure for', opts.reportName);
    return;
  }
  const base = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
  const html = renderLayout({
    title: 'Scheduled report failed',
    preheader: `${opts.reportName} could not be generated`,
    heading: 'Scheduled report failed',
    body: [
      renderParagraph(
        `We couldn't generate <strong>${escapeHtml(opts.reportName)}</strong> for its scheduled run. No report was produced.`,
      ),
      renderParagraph(opts.reason
        ? escapeHtml(opts.reason)
        : 'Your team can run it manually, or wait for the next scheduled occurrence.'),
      renderButton('View reports', `${base}/reports`),
    ].join(''),
  });

  // Platform sender (spec §8.2): this tells the MSP's own people that their
  // scheduled report did not arrive — not a customer-facing deliverable.
  await email.sendEmail({
    to: opts.recipients,
    subject: `Scheduled report failed: ${opts.reportName}`,
    html,
    purpose: 'staff.report_failure',
  });
}

/**
 * Resolves `true` once the transport accepted the message, `false` when no
 * email service is configured (nothing was sent — the schedule worker records
 * that as a failed delivery); throws whatever the transport throws.
 */
export async function emailReportRun(opts: {
  reportName: string;
  reportType: string;
  format: string;
  recipients: string[];
  rows: unknown[];
  summary?: Record<string, unknown>;
  previous?: ReportResult['previous'];
  trendLine?: string | null;
  /** Device groups the report is scoped to (#13138): named in the PDF and the body. */
  deviceGroups?: ReportDeviceGroupRef[];
  timezone: string;
  branding: ReportBranding;
  /**
   * The partner that owns the report's org — the `general` stream's sender
   * (spec §8.2). Passed IN, never read here: this module's contract is that it
   * takes address strings, a branding bag and a timezone and touches no db
   * handle (see the module docstring). Both callers already hold an org id and
   * a system DB context, so the read is theirs to make.
   *
   * `null` is allowed and means the platform sender, for a caller that cannot
   * resolve one (spec §8.1).
   */
  partnerId: string | null;
}): Promise<boolean> {
  const email = getEmailService();
  if (!email) {
    console.warn('[ReportScheduleWorker] Email service not configured; skipping recipients for', opts.reportName);
    return false;
  }
  const base = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
  const link = `${base}/reports`;
  const dateStr = new Date().toISOString().split('T')[0];

  const attachments = [] as Array<{ filename: string; content: Buffer; contentType?: string }>;
  // Before anything is rendered: a PDF of this size is slow to build and too
  // large to attach.
  const tooLargeForPdf = opts.format === 'pdf' && reportTooLargeForPdf(opts.reportType, opts.rows.length);
  if (opts.format === 'pdf' && !tooLargeForPdf) {
    // The branded PDF is the deliverable an MSP wants landing in the client's
    // inbox — render it here exactly as the web does (same shared renderer).
    try {
      // The instant, not a string: the renderer prints it in the partner's
      // date format with its timezone, like every other report path (#12048).
      const generatedAt = new Date();
      // The logo is decoded while the PDF is built and written; a large one
      // holds the process-wide large-decode slot (pngDecodeLimits.ts).
      const content = await withPngDecodeSlot(imageBytesFromDataUrl(opts.branding?.logoDataUrl), () => {
        const doc = buildReportPdf(opts.rows, {
          reportType: opts.reportType,
          generatedAt,
          timezone: opts.timezone,
          summary: opts.summary as PostureSummary | ExecutiveSummary | undefined,
          previous: opts.previous,
          branding: opts.branding,
          deviceGroups: opts.deviceGroups,
          // A designed type degrading to the generic table loses its body and
          // notes; the recipient still gets a PDF, so this is the only signal.
          onRendererFallback: ({ reportType, reason }) => {
            captureException(new Error(`Report PDF fell back to the generic renderer: ${reportType} (${reason})`));
          },
        });
        return Buffer.from(doc.output('arraybuffer'));
      });
      if (content.byteLength <= MAX_ATTACHMENT_BYTES) {
        attachments.push({ filename: `${opts.reportType}-report-${dateStr}.pdf`, content, contentType: 'application/pdf' });
      } else {
        console.warn('[ReportScheduleWorker] Attachment exceeds 5MB; sending link-only', {
          reportName: opts.reportName,
          bytes: content.byteLength,
        });
      }
    } catch (err) {
      // A render failure must not block delivery — fall back to the link-only email.
      console.error('[ReportScheduleWorker] PDF render failed; sending link-only email:', err);
    }
  } else if (opts.format !== 'pdf' && opts.rows.length > 0) {
    const csv = rowsToCsv(opts.rows, { notes: reportDeviceGroupNotes(opts.deviceGroups) });
    const content = Buffer.from(csv, 'utf8');
    if (content.byteLength <= MAX_ATTACHMENT_BYTES) {
      attachments.push({ filename: `${opts.reportType}-report-${dateStr}.csv`, content, contentType: 'text/csv' });
    } else {
      console.warn('[ReportScheduleWorker] Attachment exceeds 5MB; sending link-only', {
        reportName: opts.reportName,
        bytes: content.byteLength,
      });
    }
  }

  const bodyText =
    opts.rows.length > 0
      ? `Your scheduled report "${opts.reportName}" has been generated with ${opts.rows.length} record${opts.rows.length === 1 ? '' : 's'}.`
      : `Your scheduled report "${opts.reportName}" has been generated.`;
  const attachmentNote = tooLargeForPdf
    ? 'This report is too large for a PDF: open it in Breeze or download it as CSV.'
    : attachments.length === 0
      ? 'Open Breeze to view and download the formatted report.'
      : attachments[0]!.contentType === 'application/pdf'
        ? 'The formatted report is attached as a PDF.'
        : 'The data is attached as CSV; open Breeze for the fully formatted report.';

  const trendLine = opts.trendLine;
  const locale = resolveReportLocale(opts.branding, opts.timezone);
  const groupLines = (opts.deviceGroups ?? []).map((g) => reportDeviceGroupLine(g, locale));

  await email.sendEmail({
    to: opts.recipients,
    // The scheduled report itself IS a customer deliverable — partner lane,
    // `general` stream (spec §8.2). The partner is RESOLVED BY THE CALLER and
    // passed in: this module takes only address strings, a branding bag and a
    // timezone, and touches no db handle (module docstring). Both callers
    // already hold the report's org id and a system DB context, so the read is
    // theirs. `null` still resolves to the platform sender (§8.1).
    purpose: 'report.delivery',
    trigger: 'internal',
    partnerId: opts.partnerId,
    partnerName: opts.partnerId ? opts.branding.name ?? null : null,
    subject: `Scheduled report ready: ${opts.reportName}`,
    html: renderLayout({
      title: 'Scheduled report',
      preheader: trendLine ?? bodyText,
      heading: 'Scheduled report ready',
      body: [
        renderParagraph(escapeHtml(bodyText)),
        ...groupLines.map((line) => renderParagraph(escapeHtml(line))),
        ...(trendLine ? [renderParagraph(escapeHtml(trendLine))] : []),
        renderParagraph(escapeHtml(attachmentNote), { muted: true }),
        renderButton('View in Breeze', link),
      ].join(''),
    }),
    text: `${bodyText}${groupLines.map((line) => `\n${line}`).join('')}${trendLine ? `\n${trendLine}` : ''}\n${attachmentNote}\n${link}`,
    attachments,
  });
  return true;
}
