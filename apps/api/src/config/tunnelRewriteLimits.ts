/**
 * Limits for the Network Proxy rewrite size bound (routes/tunnelHttpRewriteBody.ts).
 *
 * They live here, with no imports, so the startup config check (validate.ts)
 * can read them without loading a route module: a worker-role process must not
 * pull the route graph in at boot (workerEntrypointClosure.contract.test.ts).
 */
const MIB = 1024 * 1024;

/** Measured: the densest link-only page of this size rewrites in about 0.6 s on a loaded host. */
export const TUNNEL_REWRITE_MAX_BYTES_DEFAULT = 2 * MIB;
export const TUNNEL_REWRITE_MAX_BYTES_MIN = 64 * 1024;
/** The decoded body is already capped at 32 MiB (tunnelHttpCore.ts), so a higher bound changes nothing. */
export const TUNNEL_REWRITE_MAX_BYTES_MAX = 32 * MIB;

export const TUNNEL_REWRITE_OVERSIZE_MODES = ['passthrough', 'refuse'] as const;
export type TunnelRewriteOversizeMode = (typeof TUNNEL_REWRITE_OVERSIZE_MODES)[number];
