import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// apps/api/src/config -> repo root is 4 levels up (same as composeBindMounts.test.ts).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * BREEZE_PREVIEW_FEATURES (feature maturity registry) is read by the API and the worker, and by
 * the web server: a hidden feature's page answers like an unknown URL unless the web server's own
 * environment lists it (apps/web/src/lib/featureMaturity.server.ts). Every standalone Compose
 * file that defines both services must hand the web service the same `.env` value the API gets,
 * or a previewed feature's pages stay not found while its API answers. Override files
 * (`docker-compose.override.yml.*`) layer on docker-compose.yml and inherit both mappings, so they
 * must not reset or replace a service's environment.
 */
const RUNTIME_COMPOSE_FILES = ['docker-compose.yml', 'deploy/docker-compose.prod.yml', 'docker-compose.dev.yml'];
const OVERRIDE_PREFIX = 'docker-compose.override.yml.';

/** Every Compose file in the repository root and deploy/, relative to the repository root. */
function composeFiles(): string[] {
  const list = (dir: string) =>
    readdirSync(path.join(REPO_ROOT, dir))
      .filter((name) => /^docker-compose[^/]*\.ya?ml$/.test(name) || name.startsWith(OVERRIDE_PREFIX))
      .map((name) => (dir === '.' ? name : `${dir}/${name}`));
  return [...list('.'), ...list('deploy')].sort();
}
const MAPPING = /^\s+BREEZE_PREVIEW_FEATURES: \$\{BREEZE_PREVIEW_FEATURES:-\}\s*$/m;

function read(rel: string): string {
  return readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

/** The text of one top-level service (`  name:` at two-space indent) up to the next one. */
function serviceBlock(text: string, name: string): string {
  const start = text.indexOf(`\n  ${name}:\n`);
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

/** The `environment:` map of one service: its lines indented deeper than the key, up to the next sibling key. */
function serviceEnvironment(text: string, name: string): string {
  const service = serviceBlock(text, name);
  const start = service.indexOf('\n    environment:\n');
  if (start < 0) return '';
  const lines = service.slice(start + '\n    environment:\n'.length).split('\n');
  const end = lines.findIndex((line) => line.trim() !== '' && !/^ {5,}/.test(line));
  return (end < 0 ? lines : lines.slice(0, end)).join('\n');
}

/** The shared API environment anchor (`x-api-env: &api-env`) up to the next top-level key. */
function apiEnvAnchor(text: string): string {
  const start = text.indexOf('\nx-api-env: &api-env');
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n[A-Za-z0-9_-]/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

describe('Compose passes BREEZE_PREVIEW_FEATURES to the web service as well as the API', () => {
  it.each(RUNTIME_COMPOSE_FILES)('%s: the API environment maps it', (rel) => {
    const text = read(rel);
    // Through the shared x-api-env anchor where the file has one, else the api service itself.
    expect(apiEnvAnchor(text) || serviceEnvironment(text, 'api')).toMatch(MAPPING);
  });

  it('covers every standalone Compose file that defines both api and web', () => {
    const files = composeFiles();
    expect(files).toContain('docker-compose.yml');
    const standalone = files.filter((rel) => {
      if (rel.startsWith(OVERRIDE_PREFIX)) return false;
      const text = read(rel);
      return serviceBlock(text, 'api') !== '' && serviceBlock(text, 'web') !== '';
    });
    expect(standalone.sort()).toEqual([...RUNTIME_COMPOSE_FILES].sort());
  });

  it('no override file resets or replaces the environment it inherits', () => {
    const overrides = composeFiles().filter((rel) => rel.startsWith(OVERRIDE_PREFIX));
    expect(overrides.length).toBeGreaterThan(0);
    const resetting = overrides.filter((rel) => /^\s+environment:\s*!(?:reset|override)\b/m.test(read(rel)));
    expect(resetting).toEqual([]);
  });

  it.each(RUNTIME_COMPOSE_FILES)('%s: the web service maps it from the same variable', (rel) => {
    const environment = serviceEnvironment(read(rel), 'web');
    expect(environment, 'no web environment block found').not.toBe('');
    expect(environment).toMatch(MAPPING);
  });

  it('reads only the environment block of the service (meta)', () => {
    const yaml = [
      'services:',
      '  web:',
      '    environment:',
      '      HOST: 0.0.0.0',
      '    labels:',
      '      BREEZE_PREVIEW_FEATURES: ${BREEZE_PREVIEW_FEATURES:-}',
      '  api:',
      '    environment:',
      '      BREEZE_PREVIEW_FEATURES: ${BREEZE_PREVIEW_FEATURES:-}',
      '',
    ].join('\n');
    expect(serviceEnvironment(yaml, 'web')).not.toMatch(MAPPING);
    expect(serviceEnvironment(yaml, 'api')).toMatch(MAPPING);
  });

  it('finds service blocks, not the rest of the file (meta)', () => {
    const text = read('docker-compose.yml');
    const web = serviceBlock(text, 'web');
    expect(web.startsWith('  web:\n')).toBe(true);
    expect(web).not.toContain('\n  api:\n');
    expect(serviceBlock(text, 'no-such-service')).toBe('');
  });
});
