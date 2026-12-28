import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_SCHEMA, load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

/**
 * Breeze's own images are published for linux/amd64 only. A service without a
 * `platform` asks for the host's own one, so on an arm64 host the first pull
 * fails with "no matching manifest" and nothing starts (#14413).
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const OWN_IMAGE = /^\$\{BREEZE_\w+_IMAGE_REF\b|^ghcr\.io\/lanternops\/breeze\//;

function ownServices(file: string): Array<[string, string | undefined]> {
  const doc = load(readFileSync(path.join(REPO_ROOT, file), 'utf8'), { schema: CORE_SCHEMA }) as {
    services: Record<string, { image?: string; platform?: string }>;
  };
  return Object.entries(doc.services)
    .filter(([, service]) => OWN_IMAGE.test(service.image ?? ''))
    .map(([name, service]) => [name, service.platform]);
}

describe.each([
  ['docker-compose.yml', '${DOCKER_PLATFORM:-linux/amd64}'],
  ['deploy/docker-compose.prod.yml', 'linux/amd64'],
])('%s', (file, platform) => {
  it('names the platform of every service that runs one of our images', () => {
    const services = ownServices(file);
    expect(services.map(([name]) => name).sort()).toEqual(['api', 'binaries-init', 'portal', 'web', 'worker']);
    expect(services.filter(([, own]) => own !== platform)).toEqual([]);
  });
});
