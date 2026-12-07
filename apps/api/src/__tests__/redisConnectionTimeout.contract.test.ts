import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(resolve(__dirname, '..', path), 'utf8');
}

describe('Redis connection timeout ownership', () => {
  it('scopes the command deadline to the shared request client', () => {
    const redis = source('services/redis.ts');
    const start = redis.indexOf('export function getRedis()');
    const end = redis.indexOf('export function isRedisAvailable()', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(redis.slice(start, end)).toMatch(/\bcommandTimeout\s*[:=]/);
    expect(redis.slice(0, start) + redis.slice(end)).not.toMatch(/\bcommandTimeout\b/);
    expect(redis).toMatch(/getRedisConnection\(\)\.duplicate\(/);
  });

  it.each(['services/eventDispatcher.ts', 'services/workspace/chatRunBridge.ts'])(
    'keeps the standalone subscriber in %s on its own connection', file => {
      const subscriber = source(file);
      expect(subscriber).toMatch(/new Redis\(/);
      expect(subscriber).not.toMatch(/\bcommandTimeout\b/);
    },
  );

  it.each([
    'routes/agentWs.ts',
    'services/clusterCacheBus.ts',
    '__tests__/integration/agentWsCredentialGeneration.integration.test.ts',
    '__tests__/integration/deviceReattachProtocol.integration.test.ts',
    '__tests__/integration/reattachStaleCallers.integration.test.ts',
  ])(
    'clears the inherited deadline on subscriber duplicates in %s', file => {
      const duplicates = [...source(file).matchAll(/\b(?:redis|getRedis\(\)!)\.duplicate\(([^)]*)\)/g)];
      expect(duplicates.length).toBeGreaterThan(0);
      for (const [, options] of duplicates) expect(options).toMatch(/commandTimeout\s*:\s*undefined\b/);
    },
  );
});
