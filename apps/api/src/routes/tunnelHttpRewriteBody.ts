/**
 * Size bound on Network Proxy body rewriting, shared by path mode
 * (tunnelHttp.ts) and host mode (tunnelHost.ts).
 *
 * The rewrite runs synchronously on the API thread and costs time linear in
 * the body, about 0.3 s per MiB for a page made only of links. The bound keeps
 * one response from holding the thread for seconds: a decoded HTML or CSS body
 * larger than TUNNEL_REWRITE_MAX_BYTES is never scanned.
 *
 * The rewrite only makes the device page's links and assets resolve through
 * the proxy. The sandbox CSP, the path token check and the header filtering
 * are applied whether or not the body is rewritten. So a larger body is passed
 * through unrewritten by default (the page loads, root-relative links may
 * break); TUNNEL_REWRITE_OVERSIZE=refuse answers 502 instead. Either way the
 * response carries TUNNEL_REWRITE_STATUS_HEADER, and the event is counted and
 * logged.
 */
import { positiveIntEnv } from '../config/env';
import { recordTunnelRewriteOversize, type TunnelHttpMode } from '../services/tunnelHttpMetrics';
import { rewriteTunnelCss, rewriteTunnelHtml, type TunnelRewriteOptions } from './tunnelHttpRewrite';
import {
  TUNNEL_REWRITE_MAX_BYTES_DEFAULT,
  TUNNEL_REWRITE_MAX_BYTES_MAX,
  TUNNEL_REWRITE_MAX_BYTES_MIN,
  TUNNEL_REWRITE_OVERSIZE_MODES,
  type TunnelRewriteOversizeMode,
} from '../config/tunnelRewriteLimits';

export {
  TUNNEL_REWRITE_MAX_BYTES_DEFAULT,
  TUNNEL_REWRITE_MAX_BYTES_MAX,
  TUNNEL_REWRITE_MAX_BYTES_MIN,
  TUNNEL_REWRITE_OVERSIZE_MODES,
  type TunnelRewriteOversizeMode,
};

/** Response header naming why a device page was not rewritten (visible in the browser's network panel). */
export const TUNNEL_REWRITE_STATUS_HEADER = 'x-breeze-tunnel-rewrite';
export const TUNNEL_REWRITE_STATUS_VALUES: Readonly<Record<TunnelRewriteOversizeMode, string>> = {
  passthrough: 'skipped; reason=size',
  refuse: 'refused; reason=size',
};

export interface TunnelRewriteLimits {
  maxBytes: number;
  oversize: TunnelRewriteOversizeMode;
}

/** Read at call time, so a changed value applies after a restart without a module reload. */
export function tunnelRewriteLimits(): TunnelRewriteLimits {
  const oversize = (process.env.TUNNEL_REWRITE_OVERSIZE ?? '').trim().toLowerCase();
  return {
    maxBytes: positiveIntEnv(
      'TUNNEL_REWRITE_MAX_BYTES',
      TUNNEL_REWRITE_MAX_BYTES_DEFAULT,
      TUNNEL_REWRITE_MAX_BYTES_MIN,
      TUNNEL_REWRITE_MAX_BYTES_MAX,
    ),
    // Anything but an explicit `refuse` keeps the page viewable.
    oversize: oversize === 'refuse' ? 'refuse' : 'passthrough',
  };
}

export type TunnelBodyRewrite =
  | { action: 'rewritten'; body: string }
  | { action: TunnelRewriteOversizeMode; bytes: number; maxBytes: number };

/**
 * Rewrite a decoded device body, unless it is larger than the bound. The size
 * check comes first: an oversized body is neither converted to a string nor
 * scanned.
 */
export function rewriteTunnelBody(
  decoded: Buffer,
  kind: 'html' | 'css',
  options: TunnelRewriteOptions,
  behavior: { injectBase?: boolean } = {},
  limits: TunnelRewriteLimits = tunnelRewriteLimits(),
): TunnelBodyRewrite {
  if (decoded.length > limits.maxBytes) {
    return { action: limits.oversize, bytes: decoded.length, maxBytes: limits.maxBytes };
  }
  const text = decoded.toString('utf8');
  return {
    action: 'rewritten',
    body: kind === 'html' ? rewriteTunnelHtml(text, options, behavior) : rewriteTunnelCss(text, options),
  };
}

/** Count and log a body that was not rewritten. Returns the status header value to set. */
export function noteTunnelRewriteOversize(
  mode: TunnelHttpMode,
  tunnelId: string,
  result: Exclude<TunnelBodyRewrite, { action: 'rewritten' }>,
): string {
  recordTunnelRewriteOversize(mode, result.action);
  console.warn(
    `[tunnel-${mode === 'path' ? 'http' : 'host'}] body not rewritten tunnel=${tunnelId} reason=size `
    + `bytes=${result.bytes} limit=${result.maxBytes} action=${result.action}`,
  );
  return TUNNEL_REWRITE_STATUS_VALUES[result.action];
}

/** Plain-text 502 body for `refuse`, shown in the viewer frame. */
export function tunnelRewriteRefusalMessage(result: { bytes: number; maxBytes: number }): string {
  return `Device page too large for the network proxy to rewrite (${result.bytes} bytes; limit ${result.maxBytes}). `
    + 'An administrator can raise TUNNEL_REWRITE_MAX_BYTES or set TUNNEL_REWRITE_OVERSIZE=passthrough.';
}
