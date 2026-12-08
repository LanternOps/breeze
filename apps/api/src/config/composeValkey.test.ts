import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

type Redis = { command?: unknown; volumes?: string[]; healthcheck?: { test?: unknown } };

function compose(rel: string) {
  return load(read(rel)) as { services: { redis: Redis }; volumes: Record<string, unknown> };
}

/**
 * Breeze runs Valkey. Its entrypoint drops root only for `valkey-server`, so
 * the wrapper must exec that name. Valkey cannot read a Redis data volume, so
 * it gets its own and leaves redis_data for a rollback to the previous release.
 */
describe.each(['docker-compose.yml', 'deploy/docker-compose.prod.yml'])('%s redis service', (rel) => {
  const doc = compose(rel);
  const redis = doc.services.redis;
  const cmd = String(redis.command ?? '');

  it('drops root through the Valkey entrypoint', () => {
    expect(cmd).toContain('exec docker-entrypoint.sh valkey-server /tmp/redis.conf');
    expect(cmd).not.toMatch(/exec (redis|valkey)-server/);
  });

  it('makes the conf private to root and the valkey group before the server starts', () => {
    expect(cmd).toMatch(
      /umask 077;[\s\S]*chown root:valkey \/tmp\/redis\.conf;[\s\S]*chmod 0640 \/tmp\/redis\.conf;[\s\S]*exec docker-entrypoint\.sh/,
    );
  });

  it('refuses a non-Valkey image and an empty or placeholder password', () => {
    expect(cmd).toContain('REDIS_IMAGE_REF must be a Valkey image');
    expect(cmd).toContain('__GENERATE_ME__');
  });

  it('health-checks with valkey-cli', () => {
    expect(JSON.stringify(redis.healthcheck?.test)).toContain('valkey-cli');
  });

  it('keeps data on valkey_data and leaves redis_data undeclared, so down -v cannot remove the rollback copy', () => {
    expect(redis.volumes).toContain('valkey_data:/data');
    expect(Object.keys(doc.volumes)).toContain('valkey_data');
    expect(Object.keys(doc.volumes)).not.toContain('redis_data');
  });
});

it('no compose file or workflow pulls a Redis image', () => {
  const files = [
    ...readdirSync(REPO_ROOT).filter((f) => /^docker-compose.*\.yml$/.test(f)),
    'deploy/docker-compose.prod.yml',
    ...readdirSync(path.join(REPO_ROOT, '.github/workflows')).map((f) => `.github/workflows/${f}`),
  ];
  const offenders = files.filter((f) => /image:\s*redis[:@]|REDIS_IMAGE_REF=redis|\bredis-(server|cli)\b/.test(read(f)));
  expect(offenders).toEqual([]);
});
