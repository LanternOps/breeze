import { fetchWithAuth } from '../../stores/auth';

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
