import { describe, expect, it } from 'vitest';
import { isRedisConfigured, sharedStateUsesRedis } from './sharedStateBackend';

describe('sharedStateUsesRedis', () => {
  it.each([
    ['no Redis variables', { NODE_ENV: 'production' }, false],
    ['blank Redis variables', { NODE_ENV: 'production', REDIS_URL: ' ', REDIS_HOST: '' }, false],
    ['a port alone', { NODE_ENV: 'production', REDIS_PORT: '6379' }, false],
    ['REDIS_URL in development', { NODE_ENV: 'development', REDIS_URL: 'redis://localhost:6379' }, true],
    ['REDIS_URL without NODE_ENV', { REDIS_URL: 'redis://localhost:6379' }, true],
    ['REDIS_HOST in staging (Compose)', { NODE_ENV: 'staging', REDIS_HOST: 'redis' }, true],
    ['only a password', { NODE_ENV: 'staging', REDIS_PASSWORD: 'x' }, true],
    ['only a password file', { NODE_ENV: 'production', REDIS_PASSWORD_FILE: '/run/secrets/redis' }, true],
    ['REDIS_URL under test', { NODE_ENV: 'test', REDIS_URL: 'redis://localhost:6379' }, false],
  ])('%s -> %s', (_name, env, expected) => {
    expect(sharedStateUsesRedis(env as NodeJS.ProcessEnv)).toBe(expected);
  });

  it('reports a configured Redis under test too; only the store choice differs', () => {
    expect(isRedisConfigured({ NODE_ENV: 'test', REDIS_HOST: 'redis' } as NodeJS.ProcessEnv)).toBe(true);
  });
});
