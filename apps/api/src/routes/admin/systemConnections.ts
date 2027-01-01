/**
 * System → Connections report (spec: docs/superpowers/specs/platform-ci/
 * 2026-09-23-system-connections-page-design.md §3).
 *
 *   GET /api/v1/admin/system/connections   { data: ConnectionsReport }
 *
 * Platform-admin only because it is mounted under `adminRoutes`, whose
 * platformAdminMiddleware gates every request (the gate's audit row records
 * method + path only). The report is read-only: GET is the only verb on
 * /connections. No DB access, so it cannot hang or fail on database state. The
 * warranty vendors' answers to our credentials are read from Redis (#12931);
 * without Redis the report comes from the env alone.
 * Values of secret vars never leave buildConnectionsReport.
 *
 *   POST /api/v1/admin/system/connections/m365-executors/probe   (#9324)
 *
 * On-demand reachability check of the configured M365 executors; see
 * services/system/connections/m365ExecutorProbe.ts.
 */
import { Hono } from 'hono';
import { buildConnectionsReport } from '../../system/connections/report';
import { getCredentialRejections } from '../../services/warrantyProviders';
import { probeM365Executors } from '../../services/system/connections/m365ExecutorProbe';
import { getLastTurnPreflight, startTurnPreflight } from '../../services/system/connections/turnPreflight';

export const systemConnectionsAdminRoutes = new Hono();

systemConnectionsAdminRoutes.get('/connections', async (c) => {
  c.header('Cache-Control', 'no-store');
  const faults = Object.fromEntries(
    [...(await getCredentialRejections())].map(([vendor, { status, since }]) => [
      `warranty-${vendor}`,
      `The vendor rejects these credentials (HTTP ${status}) since ${since.slice(0, 16).replace('T', ' ')} UTC`,
    ]),
  );
  return c.json({ data: buildConnectionsReport(process.env, undefined, faults) });
});

// #9324: on-demand reachability check for the M365 executors. POST because it
// makes outbound calls (not cacheable, not a link-prefetch target). Only the
// env-configured executor URLs are contacted; nothing is read from the request.
systemConnectionsAdminRoutes.post('/connections/m365-executors/probe', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ data: await probeM365Executors(process.env) });
});

// #9372: TURN preflight. GET returns the result cached by the one-shot startup
// check (null until it finishes); POST re-probes on demand (outbound UDP, so
// not a GET). Only TURN_HOST:TURN_PORT from the env is contacted.
systemConnectionsAdminRoutes.get('/connections/turn', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ data: getLastTurnPreflight() });
});

systemConnectionsAdminRoutes.post('/connections/turn/probe', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ data: await startTurnPreflight(process.env) });
});
