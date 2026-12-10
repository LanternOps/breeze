/**
 * How long the API keeps an idle HTTP connection open (#13765).
 *
 * It must be longer than the idle timeout of the proxy in front of the API,
 * so the proxy is always the side that retires an idle connection. Node's
 * default is 5 s and the bundled proxy keeps idle upstream connections for
 * 2 minutes: the API then closes connections the proxy still holds, and a
 * POST the proxy sends on one at that moment is answered 502, because a proxy
 * cannot replay a request body on a connection that died under it.
 *
 * 130 s also clears the usual idle timeouts of other proxies and load
 * balancers (60 to 90 s). `httpServerTimeouts.test.ts` compares it with
 * `docker/Caddyfile.prod`.
 */
export const API_KEEP_ALIVE_TIMEOUT_MS = 130_000;

/**
 * Applies the connection timeouts to a server the API or the worker starts.
 * An HTTP/2 server has no keep-alive timeout: it is left as it is, with a
 * warning, so a listener that lost this setting does not go unnoticed.
 */
export function applyHttpServerTimeouts(server: object): void {
  if ('keepAliveTimeout' in server) {
    (server as { keepAliveTimeout: number }).keepAliveTimeout = API_KEEP_ALIVE_TIMEOUT_MS;
    return;
  }
  console.warn('[http] keep-alive timeout not set: this server type has none (#13765)');
}
