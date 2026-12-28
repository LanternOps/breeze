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

describe.each(['docker-compose.yml', 'deploy/docker-compose.prod.yml'])('%s redis service', (rel) => {
  const cmd = redisCommand(rel);

  it('drops root through the image entrypoint', () => {
    expect(cmd).toContain('exec docker-entrypoint.sh redis-server /tmp/redis.conf');
    expect(cmd).not.toMatch(/exec redis-server/);
  });

  it('makes the conf private to root and the redis group before the server starts', () => {
    expect(cmd).toMatch(
      /umask 077;[\s\S]*chown root:redis \/tmp\/redis\.conf;[\s\S]*chmod 0640 \/tmp\/redis\.conf;[\s\S]*exec docker-entrypoint\.sh/,
    );
  });

  it('still refuses an empty or placeholder password', () => {
    expect(cmd).toContain('__GENERATE_ME__');
    expect(cmd).toMatch(/exit 1/);
  });
});
