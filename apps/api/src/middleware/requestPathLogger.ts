import type { MiddlewareHandler } from 'hono';
import {
  newRequestCorrelationId,
  safeMatchedRouteLabel,
} from '../services/safeRequestLabel';

type LogSink = (message: string) => void;

// Route labels of the health, readiness and metrics scrape endpoints. metricsRoutes is mounted twice.
const PROBE_ROUTES = new Set([
  '/health',
  '/health/live',
  '/health/ready',
  '/health/serving',
  '/ready',
  '/metrics/scrape',
  '/api/v1/metrics/scrape',
]);

/**
 * Request logger that never exposes a raw request path. It emits one line per
 * request, after routing, labelled with the bounded matched template. A probe
 * that answers 200 is not logged; any other probe status is.
 */
export function requestPathLogger(
  print: LogSink = (message) => console.log(message),
): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method;
    const requestId = newRequestCorrelationId(c.req.header('X-Request-Id'));
    const startedAt = Date.now();
    // Published on the context so later middleware (e.g. the global body-limit
    // gate, #3517) can correlate its own logs without re-deriving an ID.
    c.set('requestCorrelationId', requestId);
    c.header('X-Request-Id', requestId);

    try {
      await next();
    } finally {
      const route = safeMatchedRouteLabel(c);
      if (c.res.status !== 200 || !PROBE_ROUTES.has(route)) {
        const reason = c.get('rejectReason');
        print(
          `--> ${method} route=${route} status=${c.res.status} ` +
            (typeof reason === 'string' && /^[a-z0-9_]{1,64}$/.test(reason) ? `reason=${reason} ` : '') +
            `duration_ms=${Date.now() - startedAt} request_id=${requestId}`,
        );
      }
    }
  };
}
