import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level assertions on the W05 (#8144) cluster cache subscriber wiring,
 * like index.agentAdmission.test.ts: the bus's behaviour is proven in
 * clusterCacheBus.test.ts and the integration suite, never that index.ts
 * starts it before serving and stops it before the shared Redis goes away.
 *
 * Anchors are statement regexes at line start, so a comment naming the call
 * cannot satisfy them.
 */
const indexSource = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
const stmt = (pattern: RegExp): number => {
  const match = pattern.exec(indexSource);
  expect(match, String(pattern)).not.toBeNull();
  return match!.index;
};
const escape = (code: string) => code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineStart = (code: string): RegExp => new RegExp(`^[ \\t]*${escape(code)}`, 'm');

describe('cluster cache subscriber wiring (index.ts)', () => {
  it('awaits the bounded start after the startup Redis check and before the server listens', () => {
    const start = stmt(/^[ \t]*const clusterCacheOutcome = startupChecks\.redisOk\s*\?\s*await getClusterCacheBus\(\)\.start\(\)/m);
    expect(start).toBeGreaterThan(stmt(lineStart('await runStartupChecks();')));
    expect(start).toBeLessThan(stmt(lineStart('server = serve({')));
  });

  it('starts the bus without awaiting it when a configured Redis was absent at init, so it retries (#8638)', () => {
    // Without a configured Redis nothing is started: there is nothing to wait for.
    const detached = stmt(/^[ \t]*if \(!startupChecks\.redisOk && isRedisConfigured\(\)\) void getClusterCacheBus\(\)\.start\(\);/m);
    expect(indexSource.match(/getClusterCacheBus\(\)\.start\(\)/g)).toHaveLength(2);
    expect(detached).toBeGreaterThan(stmt(lineStart('await runStartupChecks();')));
    expect(detached).toBeLessThan(stmt(lineStart('server = serve({')));
  });

  it('stops the subscriber in its own shutdown phase, before the shared Redis quits', () => {
    const phases = stmt(lineStart('const report = await runShutdownPhases(['));
    const phase = stmt(/^[ \t]*\{ name: 'cluster-cache-bus', tasks: \[\(\) => getClusterCacheBus\(\)\.stop\(\)\] \}/m);
    const redis = stmt(lineStart("{ name: 'redis', tasks: [closeRedis] },"));
    expect(phase).toBeGreaterThan(phases);
    expect(phase).toBeLessThan(redis);
  });

  it('is also started by the worker entrypoint (#8639: the worker loads cluster-invalidated caches)', () => {
    // Reverses the original D8 ("only the API subscribes"): the worker's job
    // graph reads hot-path caches, so it subscribes too. Behaviour is pinned in
    // workerClusterCacheAudit.contract.test.ts and worker.boot.test.ts.
    const workerSource = readFileSync(new URL('./worker.ts', import.meta.url), 'utf8');
    expect(workerSource).toMatch(/^[ \t]*const clusterCacheOutcome = await getClusterCacheBus\(\)\.start\(\)/m);
  });
});
