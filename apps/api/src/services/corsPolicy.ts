/**
 * The app's CORS policy (moved out of index.ts so it is testable — B-W03
 * #6157, D-B23) plus the MCP `Origin` check.
 *
 * MCP Streamable HTTP requires an invalid `Origin` to be refused with 403.
 * The stateless `2026-07-28` era enforces that; the legacy era only counts it
 * this wave (Open Decision 4, default A: log-only, enforce in a follow-up
 * once 30 days of counts show which browser-hosted legacy clients exist).
 */
import type { Context } from 'hono';
import type { cors } from 'hono/cors';
import { REPORT_NOTE_HEADER } from '@breeze/shared';
import { createCorsOriginResolver } from './corsOrigins';

// Built on first use, NOT at import: index.ts loads `.env` in its body, which
// runs after every import has evaluated. Reading CORS_ALLOWED_ORIGINS /
// NODE_ENV at import would see a .env-only deployment as development.
let cachedResolver: ((origin?: string) => string | null) | null = null;

export function resolveCorsOrigin(origin?: string): string | null {
  if (!cachedResolver) {
    cachedResolver = createCorsOriginResolver({
      configuredOriginsRaw: process.env.CORS_ALLOWED_ORIGINS,
      nodeEnv: process.env.NODE_ENV,
    });
  }
  return cachedResolver(origin);
}

export const CORS_ALLOW_HEADERS: readonly string[] = Object.freeze([
  'Content-Type',
  'Authorization',
  'X-Requested-With',
  'X-API-Key',
  'X-Breeze-CSRF',
  // MCP Streamable HTTP (both eras) + SEP-2243 routing headers.
  'MCP-Protocol-Version',
  'Mcp-Session-Id',
  'Mcp-Method',
  'Mcp-Name',
  // #12427: per-request tool list mode.
  'Mcp-Tool-List',
]);

export const CORS_EXPOSE_HEADERS: readonly string[] = Object.freeze([
  'Content-Length',
  'X-Request-Id',
  // Legacy MCP clients read the minted session id; OAuth clients read the
  // step-up challenge.
  'Mcp-Session-Id',
  'WWW-Authenticate',
  // Retirement notices on deprecated endpoints (RFC 9745, RFC 8594).
  'Deprecation',
  'Sunset',
  'Link',
  // How long to wait after a 429 or 503.
  'Retry-After',
  // A report download that is CSV because the run is too large for a PDF.
  REPORT_NOTE_HEADER,
]);

export const CORS_MIDDLEWARE_OPTIONS: Parameters<typeof cors>[0] = {
  origin: (origin) => resolveCorsOrigin(origin),
  credentials: true,
  allowHeaders: [...CORS_ALLOW_HEADERS],
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  exposeHeaders: [...CORS_EXPOSE_HEADERS],
  maxAge: 86400,
};

// Legacy-era disallowed-Origin counter (per process). Logs the FIRST
// occurrence in each 60 s window with the process boot total, so a single
// stray request still produces a line; the enforcement follow-up reads
// `totalSinceBoot` per instance.
const LEGACY_ORIGIN_LOG_WINDOW_MS = 60_000;
let legacyRejectTotal = 0;
let legacyWindowStart = 0;

function countLegacyOriginReject(): void {
  legacyRejectTotal += 1;
  const now = Date.now();
  if (legacyWindowStart !== 0 && now - legacyWindowStart < LEGACY_ORIGIN_LOG_WINDOW_MS) return;
  legacyWindowStart = now;
  console.warn('[MCP] legacy-era request with a disallowed Origin (log-only; enforcement is a follow-up)', {
    windowSeconds: 60,
    totalSinceBoot: legacyRejectTotal,
  });
}

/** Process-lifetime count of legacy-era requests whose Origin would be refused. */
export function mcpLegacyOriginRejectCount(): number {
  return legacyRejectTotal;
}

/**
 * Returns a 403 response for a stateless-era request whose present `Origin`
 * the app's CORS policy rejects; otherwise null. Legacy era: never refuses,
 * only counts.
 */
export function checkMcpOrigin(c: Context, era: 'legacy' | 'modern'): Response | null {
  const origin = c.req.header('Origin');
  if (!origin || resolveCorsOrigin(origin)) return null;
  if (era === 'legacy') {
    countLegacyOriginReject();
    return null;
  }
  // Id-less JSON-RPC error body, per the transport spec.
  return c.json({ jsonrpc: '2.0', error: { code: -32600, message: 'Origin not allowed' } }, 403);
}

/** Test-only. */
export function __resetMcpOriginCountersForTests(): void {
  legacyRejectTotal = 0;
  legacyWindowStart = 0;
  cachedResolver = null;
}
