import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * Redis must start through the image entrypoint so it drops root to the
 * redis user. A bare `exec redis-server` in the wrapper runs as root.
 */
function redisCommand(rel: string): string {
  const doc = load(readFileSync(path.join(REPO_ROOT, rel), 'utf8')) as {
    services?: Record<string, { command?: unknown }>;
  };
  return String(doc.services?.redis?.command ?? '');
}

describe('redis compose service privilege drop', () => {
  it.each(['docker-compose.yml', 'deploy/docker-compose.prod.yml'])(
    '%s starts redis through the image entrypoint',
    (rel) => {
      const cmd = redisCommand(rel);
      expect(cmd).toContain('exec docker-entrypoint.sh redis-server /tmp/redis.conf');
      expect(cmd).not.toMatch(/exec redis-server/);
    },
  );

  it.each(['docker-compose.yml', 'deploy/docker-compose.prod.yml'])(
    '%s keeps the conf private to root and the redis group',
    (rel) => {
      const cmd = redisCommand(rel);
      expect(cmd).toContain('umask 077');
      expect(cmd).toContain('chown root:redis /tmp/redis.conf');
      expect(cmd).toContain('chmod 0640 /tmp/redis.conf');
    },
  );

  it.each(['docker-compose.yml', 'deploy/docker-compose.prod.yml'])(
    '%s still refuses an empty or placeholder password',
    (rel) => {
      const cmd = redisCommand(rel);
      expect(cmd).toContain('__GENERATE_ME__');
      expect(cmd).toMatch(/exit 1/);
    },
  );
});
