import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

// apps/api/src/config -> repo root is 4 levels up (same as composeBindMounts.test.ts).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

// Alloy needs uid 0 only to list the 0710 root:root Docker log directories;
// this pins the least privilege that still reads them, so it can't widen silently.
const compose = load(readFileSync(path.join(REPO_ROOT, 'docker-compose.monitoring.yml'), 'utf8')) as {
  services: Record<string, Record<string, unknown>>;
};
const alloy = compose.services.alloy!;

describe('monitoring overlay Alloy service', () => {
  it('has no promtail service', () => {
    expect(compose.services.promtail).toBeUndefined();
  });

  it('pins Alloy by digest behind ALLOY_IMAGE_REF', () => {
    expect(alloy.image).toMatch(/^\$\{ALLOY_IMAGE_REF:-grafana\/alloy:v[\d.]+@sha256:[0-9a-f]{64}\}$/);
  });

  it('runs with only DAC_READ_SEARCH on a read-only root', () => {
    expect(alloy.user).toBe('0:0');
    expect(alloy.cap_drop).toEqual(['ALL']);
    expect(alloy.cap_add).toEqual(['DAC_READ_SEARCH']);
    expect(alloy.security_opt).toContain('no-new-privileges:true');
    expect(alloy.read_only).toBe(true);
    expect(alloy.ports).toBeUndefined();
  });

  it('mounts only its config, the log files, its state, and the old positions', () => {
    expect(alloy.volumes).toEqual([
      './monitoring/alloy-config.alloy:/etc/alloy/config.alloy:ro',
      '/var/lib/docker/containers:/var/lib/docker/containers:ro',
      'alloy_data:/var/lib/alloy-data',
      'promtail_positions:/var/lib/promtail:ro',
    ]);
  });

  it('starts without waiting on the Loki healthcheck, which the Loki image cannot run', () => {
    expect(alloy.depends_on).toEqual({ loki: { condition: 'service_started' } });
  });

  it('disables usage reporting and uses a storage path uid 0 can write', () => {
    expect(alloy.command).toEqual([
      'run',
      '/etc/alloy/config.alloy',
      '--storage.path=/var/lib/alloy-data',
      '--disable-reporting',
    ]);
  });
});
