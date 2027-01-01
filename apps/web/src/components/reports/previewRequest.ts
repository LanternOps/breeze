import { fetchWithAuth } from '../../stores/auth';
import { i18n } from '../../lib/i18n';
import { seriesFriendlyError } from './series/seriesApi';

/** The body of `POST /reports/generate`: the whole of what decides a report. */
export type GenerateReportRequest = {
  type: string;
  config: Record<string, unknown>;
  format: string;
  orgId?: string;
  /** Answer only the first rows, plus how many there are. */
  previewRows?: number;
  /** The saved report that is previewed: its stored sites and organization apply. */
  reportId?: string;
};

/** Only what decides the rows: a new name, schedule, recipient or file format shows the same rows. */
export function rowsKey({ type, config, orgId, reportId }: GenerateReportRequest): string {
  const { schedule: _schedule, emailRecipients: _recipients, ...rest } = config;
  return JSON.stringify([type, orgId ?? null, reportId ?? null, rest]);
}

/** Why the API refused (409) to make a report, in the words it wrote for the
 *  reader: `error` for a report with too many rows, `message` for the others.
 *  Null for any other answer, and for a refusal that is only a code. */
export function refusalReason(status: number, body: unknown): string | null {
  if (status !== 409 || typeof body !== 'object' || body === null) return null;
  const { error, code, message } = body as { error?: unknown; code?: unknown; message?: unknown };
  const reason = code === 'report_too_many_rows' ? error : message;
  return typeof reason === 'string' && reason ? reason : null;
}

/** Why a report was refused (403), in the language of the person; undefined when the answer names no known reason. */
export function deniedReason(body: unknown): string | undefined {
  const { error, code } = (body ?? {}) as { error?: unknown; code?: unknown };
  if (typeof code === 'string' && i18n.exists(`errors:${code}`)) return i18n.t(/* i18n-dynamic */ `errors:${code}`);
  return typeof error === 'string' ? seriesFriendlyError(error, body) : undefined;
}

/** As long as `fetchWithAuth` waits when it is given no signal. */
const TIMEOUT_MS = 30_000;

/** Ask for a report to show on screen. `cancel` ends a request that nobody waits for any more. */
export function requestPreview(request: GenerateReportRequest): { response: Promise<Response>; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), TIMEOUT_MS);
  // runaction-exempt: shows a report, creates and changes nothing; the panel it
  // fills shows a failure in place.
  const response = fetchWithAuth('/reports/generate', {
    method: 'POST',
    body: JSON.stringify(request),
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
  return { response, cancel: () => controller.abort() };
}
