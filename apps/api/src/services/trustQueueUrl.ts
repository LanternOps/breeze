/** Link to the operator trust queue for ops alerts; null when no web app URL is configured. */
export function trustQueueUrl(): string | null {
  const base = (process.env.PUBLIC_APP_URL || process.env.DASHBOARD_URL)?.trim();
  return base ? `${base.replace(/\/+$/, '')}/admin/trust-queue` : null;
}
