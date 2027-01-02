/**
 * Where short-lived state that several API processes must agree on is kept:
 * Redis whenever this deployment configures one, this process's memory when it
 * does not (#13656 W4e).
 *
 * "Configured" is a statement about the environment, not about health. While a
 * configured Redis is down the answer stays `true`: a store then refuses with a
 * retryable error instead of writing to memory another process cannot see.
 *
 * NODE_ENV=test stays in memory, as in services/remoteSessionAuth.ts, so suites
 * do not share state through the test Redis. A suite that covers the Redis path
 * sets another NODE_ENV before it loads the module under test.
 *
 * LEAF: no imports.
 */

/** The variables services/redis.ts `resolveRedisUrl` builds its address from. */
const REDIS_CONFIG_VARS = ['REDIS_URL', 'REDIS_HOST', 'REDIS_PASSWORD', 'REDIS_PASSWORD_FILE'] as const;

export function isRedisConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return REDIS_CONFIG_VARS.some((name) => (env[name] ?? '').trim() !== '');
}

export function sharedStateUsesRedis(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NODE_ENV ?? '').trim().toLowerCase() !== 'test' && isRedisConfigured(env);
}
