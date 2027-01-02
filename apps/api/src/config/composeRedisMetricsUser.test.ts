import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_SCHEMA, defineMappingTag, defineScalarTag, defineSequenceTag, load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

/**
 * The monitoring overlay's Redis exporter reads metrics with its own Redis
 * user, limited to the read-only commands it needs, instead of the full
 * Redis password.
 *
 * - Both base Compose files pass REDIS_METRICS_PASSWORD to the Redis
 *   container with an empty default. When it is set, the Redis container adds
 *   a `breeze-metrics` ACL user: no key access, every command denied except
 *   the read-only ones the exporter uses. CONFIG is not among them (CONFIG GET
 *   returns the main password), so the exporter's config scrape is turned off
 *   for this user.
 * - It is not a Compose secret: Compose refuses to start a service whose
 *   environment-sourced secret names an unset variable, so an upgrade that
 *   keeps an older .env (without the variable) would leave Redis, and with it
 *   the whole stack, down. Guided setup generates the value on install and on
 *   --upgrade; when it is absent the metrics user is simply not created.
 * - The overlay's exporter only ever uses that user, and the full Redis
 *   password is not mounted into it. Without REDIS_METRICS_PASSWORD it stops
 *   with a message naming the setting. Keeping the full-password fallback is
 *   an opt-in override, docker-compose.monitoring.legacy-redis.yml.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const passthroughTag = (tag: string) => [
  defineScalarTag(tag, { resolve: (source: string) => source, identify: () => false }),
  defineSequenceTag<unknown[]>(tag, { identify: () => false, create: () => [], addItem: (items, value) => { items.push(value); } }),
  defineMappingTag<Map<unknown, unknown>>(tag, {
    identify: () => false,
    create: () => new Map(),
    addPair: (map, key, value) => { map.set(key, value); return ''; },
    has: (map, key) => map.has(key),
    keys: (map) => map.keys(),
    get: (map, key) => map.get(key),
  }),
];
const COMPOSE_SCHEMA = CORE_SCHEMA.withTags([...passthroughTag('!reset'), ...passthroughTag('!override')]);

type Service = { image?: string; entrypoint?: unknown; command?: string; secrets?: string[]; environment?: Record<string, string> };
type ComposeFile = { services: Record<string, Service>; secrets?: Record<string, { environment?: string; file?: string }> };

function compose(rel: string): ComposeFile {
  return load(readFileSync(path.join(REPO_ROOT, rel), 'utf8'), { schema: COMPOSE_SCHEMA }) as ComposeFile;
}

const BASES = ['docker-compose.yml', 'deploy/docker-compose.prod.yml'];

describe.each(BASES)('%s: Redis defines a read-only metrics user', (file) => {
  const doc = compose(file);
  const redis = doc.services.redis!;

  it('reads REDIS_METRICS_PASSWORD from an environment variable with an empty default, not a Compose secret', () => {
    expect(redis.environment?.REDIS_METRICS_PASSWORD).toBe('${REDIS_METRICS_PASSWORD:-}');
    expect(redis.secrets ?? []).not.toContain('redis_metrics_password');
    expect(doc.secrets?.redis_metrics_password).toBeUndefined();
  });

  it('keeps the metrics password out of the Redis server process environment', () => {
    const command = redis.command ?? '';
    expect(command).toMatch(/metrics_password="\$\$\{REDIS_METRICS_PASSWORD:-\}";\s*unset REDIS_METRICS_PASSWORD;/);
    expect(command.indexOf('unset REDIS_METRICS_PASSWORD')).toBeLessThan(command.indexOf('exec docker-entrypoint.sh'));
  });

  it('adds the breeze-metrics ACL user only when the secret is set, with no key access and read-only commands', () => {
    const command = redis.command ?? '';
    const userLine = command.match(/user breeze-metrics on [^"]*/)?.[0] ?? '';
    expect(userLine).toContain('resetkeys');
    expect(userLine).toContain('resetchannels');
    expect(userLine).toContain('-@all');
    expect(userLine).toContain('+info');
    expect(userLine).toContain('+ping');
    for (const forbidden of ['+@all', '+@write', '+@admin', '+@dangerous', '+config', '~*', '+eval', '+keys', '+get ']) {
      expect(userLine).not.toContain(forbidden);
    }
    // Still refuses to start without the main password.
    expect(command).toContain('requirepass $$password');
  });

  it('may count slow-log entries but not read them (SLOWLOG GET returns command arguments)', () => {
    const userLine = (redis.command ?? '').match(/user breeze-metrics on [^"]*/)?.[0] ?? '';
    expect(userLine).toContain('+slowlog|len');
    expect(userLine).not.toContain('+slowlog|get');
    expect(userLine).not.toMatch(/\+slowlog(\s|$)/);
  });

  // Runs the wrapper's metrics-user step on its own, with the config file in a
  // temporary directory, to see what it writes for a given value.
  const metricsStep = (() => {
    const command = (redis.command ?? '').replace(/\$\$/g, '$');
    const start = command.indexOf('metrics_password=');
    const end = command.indexOf('esac;', start) + 'esac;'.length;
    return command.slice(start, end);
  })();
  function runMetricsStep(value: string): { conf: string; stderr: string; status: number | null } {
    const dir = mkdtempSync(path.join(tmpdir(), 'redis-metrics-step-'));
    try {
      const conf = path.join(dir, 'redis.conf');
      const script = `: > "${conf}"; ${metricsStep.replaceAll('/tmp/redis.conf', `"${conf}"`)}`;
      const run = spawnSync('sh', ['-ec', script], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', REDIS_METRICS_PASSWORD: value },
        encoding: 'utf8',
      });
      return { conf: readFileSync(conf, 'utf8'), stderr: run.stderr, status: run.status };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes the metrics user for an ordinary value', () => {
    expect(metricsStep).toMatch(/^metrics_password=[\s\S]*esac;$/);
    const run = runMetricsStep('0123abcdef');
    expect(run.status).toBe(0);
    expect(run.conf).toMatch(/^user breeze-metrics on >0123abcdef /m);
  });

  it('writes nothing for an empty value', () => {
    const run = runMetricsStep('');
    expect(run.status).toBe(0);
    expect(run.conf).toBe('');
    expect(run.stderr).toBe('');
  });

  it.each([
    ['whitespace', 'abc def'],
    ['a double quote', 'abc"def'],
    ['a single quote', "abc'def"],
    ['a backslash', 'abc\\def'],
  ])('creates no metrics user, and says so, for a value containing %s', (_label, value) => {
    const run = runMetricsStep(value);
    expect(run.status).toBe(0);
    expect(run.conf).toBe('');
    expect(run.stderr).toContain('REDIS_METRICS_PASSWORD');
    expect(run.stderr).toContain('the read-only metrics user was not created');
  });
});

describe('docker-compose.monitoring.yml: the exporter reads metrics only as the metrics user', () => {
  const doc = compose('docker-compose.monitoring.yml');
  const exporter = doc.services['redis-exporter']!;
  const command = exporter.command ?? '';

  it('does not mount the Redis password secret, and reads the metrics password from the environment with an empty default', () => {
    expect(exporter.secrets ?? []).not.toContain('redis_password');
    expect(exporter.secrets ?? []).not.toContain('redis_metrics_password');
    expect(exporter.environment?.REDIS_METRICS_PASSWORD).toBe('${REDIS_METRICS_PASSWORD:-}');
    expect(doc.secrets?.redis_metrics_password).toBeUndefined();
  });

  it('authenticates as breeze-metrics with the metrics password, without the config scrape', () => {
    expect(command).toContain('REDIS_USER=breeze-metrics');
    expect(command).toMatch(/metrics_password="\$\$\{REDIS_METRICS_PASSWORD:-\}";\s*unset REDIS_METRICS_PASSWORD;/);
    expect(command).toContain('REDIS_EXPORTER_CONFIG_COMMAND=-');
    expect(command).toContain('exec /redis_exporter');
  });

  // The image's entrypoint is the exporter and its plain variant has no shell, so
  // without both of these the script never runs (#15522).
  it('can run its shell script: the entrypoint is cleared and the default image has a shell', () => {
    expect(exporter.entrypoint).toEqual([]);
    expect(command).toMatch(/^sh -ec '/);
    expect(exporter.image).toMatch(/^\$\{REDIS_EXPORTER_IMAGE_REF:-oliver006\/redis_exporter:v[\d.]+-alpine@sha256:[0-9a-f]{64}\}$/);
  });

  it('stops with a message naming the setting and the opt-in override when the metrics password is not set', () => {
    expect(command).not.toContain('/run/secrets/redis_password');
    expect(command).toMatch(/ERROR[^']*REDIS_METRICS_PASSWORD[^']*docker-compose\.monitoring\.legacy-redis\.yml/);
    expect(command).toMatch(/exit 1;/);
    expect(command.indexOf('exit 1;')).toBeLessThan(command.indexOf('exec /redis_exporter'));
  });
});

describe('docker-compose.monitoring.legacy-redis.yml: an opt-in full-password fallback for the exporter', () => {
  const load = () => {
    const doc = compose('docker-compose.monitoring.legacy-redis.yml');
    const exporter = doc.services['redis-exporter'];
    return { services: Object.keys(doc.services), exporter, command: exporter?.command ?? '' };
  };

  it('changes only the exporter, and mounts the Redis password secret for it', () => {
    const { services, exporter } = load();
    expect(services).toEqual(['redis-exporter']);
    expect(exporter?.secrets).toEqual(['redis_password']);
  });

  it('clears the entrypoint, so that its shell script runs (#15522)', () => {
    expect(load().exporter?.entrypoint).toEqual([]);
  });

  it('still prefers the metrics user when the metrics password is set', () => {
    const { command } = load();
    expect(command).toContain('REDIS_USER=breeze-metrics');
    expect(command).toMatch(/metrics_password="\$\$\{REDIS_METRICS_PASSWORD:-\}";\s*unset REDIS_METRICS_PASSWORD;/);
    expect(command).toContain('REDIS_EXPORTER_CONFIG_COMMAND=-');
  });

  it('falls back to the full password with a warning when the metrics password is not set', () => {
    const { command } = load();
    expect(command).toMatch(/WARNING[^']*REDIS_METRICS_PASSWORD/);
    expect(command).toContain('/run/secrets/redis_password');
    expect(command).toContain('exec /redis_exporter');
  });
});

describe('no secret in a tracked Compose file is sourced from REDIS_METRICS_PASSWORD', () => {
  // An environment-sourced secret whose variable is unset stops `docker compose up`
  // for every service that mounts it; an .env from before this setting must keep working.
  it.each([...BASES, 'docker-compose.monitoring.yml', 'docker-compose.monitoring.legacy-redis.yml'])('%s', (file) => {
    const secrets = compose(file).secrets ?? {};
    for (const [name, def] of Object.entries(secrets)) {
      expect({ name, environment: def.environment }).not.toEqual({ name, environment: 'REDIS_METRICS_PASSWORD' });
    }
  });
});
