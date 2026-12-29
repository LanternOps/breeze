/**
 * Third-party patch outcomes (#14129, plan W2a Task 4) registration contract: both agent transports
 * must route the three outcome-carrying command results to the outcome handlers. The HTTP route
 * dispatches only the types in its set (plan P6: install_patches was missing there).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const HANDLERS = {
  install_patches: 'handleInstallPatchesWithOutcomes',
  verify_packages: 'handleVerifyPackagesResult',
  repair_package: 'handleRepairPackageResult',
} as const;

describe('patch outcome result registrations', () => {
  const httpSet = source('../../routes/agents/commands.ts')
    .match(/const REGISTRY_DISPATCHED_COMMAND_TYPES = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
  const registry = source('../commandResultHandlers.ts');

  it.each(Object.entries(HANDLERS))('%s is in the HTTP dispatch set and the shared registry', (type, handler) => {
    expect(httpSet).toContain(`'${type}'`);
    expect(registry).toContain(`${type}: ${handler},`);
  });
});
