/**
 * Feature maturity registry: background work owned by a hidden feature must not run.
 *
 * Workers stay registered (the readiness manifest counts their consumers, so dropping a
 * registration would mark the process not ready). Instead each owned worker or event subscriber
 * module checks the feature itself, first thing: `isFeatureVisible('<key>')` (return early) or
 * `assertFeatureVisible('<key>')` (throw).
 *
 * Enumerates outward from the real registries (WORKER_REGISTRY, EVENT_SUBSCRIBER_IDS) against
 * each hidden key's ownership manifest (`@breeze/shared/featureOwnership`):
 * - structural, every manifest: declared names exist, declared modules exist;
 * - outward, enforced manifests: every registered worker matching `workerPattern` is declared;
 * - gated, enforced manifests: every declared module calls the predicate with its key.
 *
 * Behavioural processor tests (work actually skipped) belong to the change that enforces a key.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import { WORKER_REGISTRY } from './workerRegistry';
import { EVENT_SUBSCRIBER_IDS } from './eventSubscriberIds';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const manifests = Object.values(HIDDEN_FEATURE_OWNERSHIP) as HiddenFeatureOwnership[];
const workerNames: readonly string[] = WORKER_REGISTRY.map((w) => w.name);
const subscriberIds: readonly string[] = EVENT_SUBSCRIBER_IDS;

interface Registries {
  readonly workerNames: readonly string[];
  readonly subscriberIds: readonly string[];
  readonly moduleExists: (repoPath: string) => boolean;
  readonly readModule: (repoPath: string) => string;
}

const realRegistries: Registries = {
  workerNames,
  subscriberIds,
  moduleExists: (repoPath) => existsSync(resolve(REPO_ROOT, repoPath)),
  readModule: (repoPath) => readFileSync(resolve(REPO_ROOT, repoPath), 'utf8'),
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Structural problems: declared entries that do not resolve to anything real. */
function structuralViolations(manifest: HiddenFeatureOwnership, reg: Registries): string[] {
  const out: string[] = [];
  for (const worker of manifest.workers) {
    if (!reg.workerNames.includes(worker.name)) out.push(`${manifest.key}: worker ${worker.name} is not in WORKER_REGISTRY`);
    if (!reg.moduleExists(worker.module)) out.push(`${manifest.key}: worker module ${worker.module} does not exist`);
  }
  for (const subscriber of manifest.eventSubscribers) {
    if (!reg.subscriberIds.includes(subscriber.id)) out.push(`${manifest.key}: subscriber ${subscriber.id} is not in EVENT_SUBSCRIBER_IDS`);
    if (!reg.moduleExists(subscriber.module)) out.push(`${manifest.key}: subscriber module ${subscriber.module} does not exist`);
  }
  return out;
}

/** Gating problems, enforced manifests only: unclaimed matching workers, modules without the check. */
function gatingViolations(manifest: HiddenFeatureOwnership, reg: Registries): string[] {
  const out: string[] = [];
  const declared = new Set(manifest.workers.map((w) => w.name));
  if (manifest.workerPattern) {
    for (const name of reg.workerNames) {
      if (manifest.workerPattern.test(name) && !declared.has(name)) {
        out.push(`${manifest.key}: registered worker ${name} matches workerPattern but is not declared`);
      }
    }
  }
  const check = new RegExp(`\\b(?:isFeatureVisible|assertFeatureVisible)\\(\\s*['"]${escapeRegExp(manifest.key)}['"]\\s*\\)`);
  const modules = [...manifest.workers.map((w) => w.module), ...manifest.eventSubscribers.map((s) => s.module)];
  for (const module of new Set(modules)) {
    if (!reg.moduleExists(module)) continue; // reported by structuralViolations
    if (!check.test(reg.readModule(module))) {
      out.push(`${manifest.key}: ${module} never calls isFeatureVisible('${manifest.key}') or assertFeatureVisible('${manifest.key}')`);
    }
  }
  return out;
}

describe('hidden-feature workers and event subscribers (feature maturity registry)', () => {
  it('reads non-trivial registries (guards the guard)', () => {
    expect(workerNames.length).toBeGreaterThan(50);
    expect(subscriberIds.length).toBeGreaterThan(5);
  });

  it('keeps the reference key enforced', () => {
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.enforced).toBe(true);
  });

  it('every declared worker and subscriber resolves (all manifests)', () => {
    expect(manifests.flatMap((m) => structuralViolations(m, realRegistries))).toEqual([]);
  });

  it('every enforced manifest claims its workers and each owned module checks the feature', () => {
    expect(manifests.filter((m) => m.enforced).flatMap((m) => gatingViolations(m, realRegistries))).toEqual([]);
  });
});

// Proves the checks above can fail: no enforced key owns a worker yet, so they would pass
// vacuously without these fixtures.
describe('checker fixtures', () => {
  const fixtureRegistries: Registries = {
    workerNames: ['cloudThingSyncWorker', 'cloudThingRetention', 'unrelatedWorker'],
    subscriberIds: ['cloud-thing-events'],
    moduleExists: (p) => p !== 'apps/api/src/jobs/missing.ts',
    readModule: (p) => ({
      'apps/api/src/jobs/gated.ts': "export async function process() {\n  if (!isFeatureVisible('c2c_backup')) return { skipped: 'feature_hidden' as const };\n}",
      'apps/api/src/jobs/asserted.ts': "export function enqueue() { assertFeatureVisible( 'c2c_backup' ); }",
      'apps/api/src/jobs/ungated.ts': 'export async function process() { return doWork(); }',
      'apps/api/src/jobs/wrongKey.ts': "if (!isFeatureVisible('device_compare')) return;",
    })[p] ?? '',
  };

  const base: HiddenFeatureOwnership = {
    key: 'c2c_backup', scope: 'whole', enforced: true,
    apiRoutes: [], webPaths: [], webComponents: [], aiTools: [],
    workers: [], eventSubscribers: [], promptPhrases: [],
  };

  it('accepts modules that call either predicate with the key', () => {
    const manifest: HiddenFeatureOwnership = {
      ...base,
      workerPattern: /^cloudThing/,
      workers: [
        { name: 'cloudThingSyncWorker', module: 'apps/api/src/jobs/gated.ts' },
        { name: 'cloudThingRetention', module: 'apps/api/src/jobs/asserted.ts' },
      ],
      eventSubscribers: [{ id: 'cloud-thing-events', module: 'apps/api/src/jobs/gated.ts' }],
    };
    expect(structuralViolations(manifest, fixtureRegistries)).toEqual([]);
    expect(gatingViolations(manifest, fixtureRegistries)).toEqual([]);
  });

  it('flags a module that never checks the feature, or checks another key', () => {
    const manifest: HiddenFeatureOwnership = {
      ...base,
      workers: [
        { name: 'cloudThingSyncWorker', module: 'apps/api/src/jobs/ungated.ts' },
        { name: 'cloudThingRetention', module: 'apps/api/src/jobs/wrongKey.ts' },
      ],
    };
    expect(gatingViolations(manifest, fixtureRegistries)).toEqual([
      "c2c_backup: apps/api/src/jobs/ungated.ts never calls isFeatureVisible('c2c_backup') or assertFeatureVisible('c2c_backup')",
      "c2c_backup: apps/api/src/jobs/wrongKey.ts never calls isFeatureVisible('c2c_backup') or assertFeatureVisible('c2c_backup')",
    ]);
  });

  it('flags a registered worker that matches the pattern but is not declared', () => {
    const manifest: HiddenFeatureOwnership = {
      ...base,
      workerPattern: /^cloudThing/,
      workers: [{ name: 'cloudThingSyncWorker', module: 'apps/api/src/jobs/gated.ts' }],
    };
    expect(gatingViolations(manifest, fixtureRegistries)).toEqual([
      'c2c_backup: registered worker cloudThingRetention matches workerPattern but is not declared',
    ]);
  });

  it('flags stale names and missing modules', () => {
    const manifest: HiddenFeatureOwnership = {
      ...base,
      workers: [{ name: 'goneWorker', module: 'apps/api/src/jobs/missing.ts' }],
      eventSubscribers: [{ id: 'gone-subscriber', module: 'apps/api/src/jobs/gated.ts' }],
    };
    expect(structuralViolations(manifest, fixtureRegistries)).toEqual([
      'c2c_backup: worker goneWorker is not in WORKER_REGISTRY',
      'c2c_backup: worker module apps/api/src/jobs/missing.ts does not exist',
      'c2c_backup: subscriber gone-subscriber is not in EVENT_SUBSCRIBER_IDS',
    ]);
  });

  it('resolves real module paths from the repo root', () => {
    expect(realRegistries.moduleExists('apps/api/src/services/workerRegistry.ts')).toBe(true);
    expect(realRegistries.moduleExists('apps/api/src/jobs/no-such-module.ts')).toBe(false);
  });
});
