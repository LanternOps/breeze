/**
 * The size limits of the software report in a scheduled email (#14914): a PDF
 * is built up to 4,000 rows, decided from the row count before anything is
 * rendered, and a run refused for its size tells the recipients why.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendEmail = vi.fn(async (_params: unknown) => undefined);
vi.mock('./email', () => ({ getEmailService: () => ({ sendEmail }) }));
const buildReportPdf = vi.fn((..._args: unknown[]) => ({ output: () => new ArrayBuffer(8) }));
vi.mock('@breeze/shared/reportPdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/reportPdf')>()),
  buildReportPdf: (...args: unknown[]) => buildReportPdf(...args),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { emailReportFailure, emailReportRun } from './reportDelivery';

type Mail = { html: string; text?: string; attachments?: Array<{ filename: string }> };
const mail = () => sendEmail.mock.calls[0]![0] as Mail;
const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ softwareName: `App ${i}`, deviceHostname: 'pc-1' }));
const TOO_LARGE = 'This report is too large for a PDF: open it in Breeze or download it as CSV.';

const run = (reportType: string, format: string, count: number) => emailReportRun({
  reportName: 'Software', reportType, format, recipients: ['ops@example.com'], rows: rows(count),
  timezone: 'UTC', branding: { name: null, logoDataUrl: null, logoAspect: null }, partnerId: null,
});

beforeEach(() => vi.clearAllMocks());

describe('software report email', () => {
  it('attaches the PDF of a run of 4,000 rows', async () => {
    await run('software_inventory', 'pdf', 4000);
    expect(buildReportPdf).toHaveBeenCalledOnce();
    expect(mail().attachments).toHaveLength(1);
    expect(mail().text).not.toContain(TOO_LARGE);
  });

  it('sends the link and one sentence for 4,001 rows, and never builds the PDF', async () => {
    await expect(run('software_inventory', 'pdf', 4001)).resolves.toBe(true);
    expect(buildReportPdf).not.toHaveBeenCalled();
    expect(mail().attachments).toEqual([]);
    expect(mail().html).toContain(TOO_LARGE);
    expect(mail().text).toContain(`${TOO_LARGE}\n`);
    expect(mail().text).toContain('/reports');
    expect(mail().text).toContain('4001 records');
  });

  it('still attaches CSV above 4,000 rows when the report is a CSV report', async () => {
    await run('software_inventory', 'csv', 4001);
    expect(mail().attachments?.[0]?.filename).toMatch(/\.csv$/);
    expect(mail().text).not.toContain(TOO_LARGE);
  });

  it('leaves every other report type as it was', async () => {
    await run('device_inventory', 'pdf', 4001);
    expect(buildReportPdf).toHaveBeenCalledOnce();
    expect(mail().attachments).toHaveLength(1);
  });
});

describe('failure notice', () => {
  it('names the reason when the caller passes one, escaped', async () => {
    await emailReportFailure({ reportName: 'Software', recipients: ['ops@example.com'], reason: 'Too many <rows>.' });
    expect(mail().html).toContain('Too many &lt;rows&gt;.');
    // Running it again unchanged would only fail again.
    expect(mail().html).not.toContain('run it manually');
  });
});
