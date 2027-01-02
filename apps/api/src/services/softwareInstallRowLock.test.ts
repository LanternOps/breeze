import { describe, expect, it, vi } from 'vitest';
import { deploymentIdOfInstall, isPolicyWindowRow, lockInstallRowsOfCommands } from './softwareInstallRowLock';

// The locks themselves are proven on real Postgres, in
// `__tests__/integration/softwareInstallLockOrder.integration.test.ts`.

const DEPLOYMENT = '5b0f2f0a-6c1e-4d3a-9f55-0a1b2c3d4e5f';

describe('isPolicyWindowRow', () => {
  it('goes by the end of the wait alone', () => {
    expect(isPolicyWindowRow({ windowWaitUntil: new Date(0) })).toBe(true);
    expect(isPolicyWindowRow({ windowWaitUntil: null })).toBe(false);
  });
});

describe('deploymentIdOfInstall', () => {
  it('reads the deployment of an install', () => {
    expect(deploymentIdOfInstall({ type: 'software_install', payload: { deploymentId: DEPLOYMENT } })).toBe(DEPLOYMENT);
    expect(deploymentIdOfInstall({ type: 'software_install', payload: { deploymentId: DEPLOYMENT.toUpperCase() } })).toBe(DEPLOYMENT);
  });

  it.each([
    ['another type', 'software_uninstall', { deploymentId: DEPLOYMENT }],
    ['no payload', 'software_install', null],
    ['a payload without a deployment', 'software_install', {}],
    ['a deployment that is not an id', 'software_install', { deploymentId: 'not-an-id' }],
    ['a deployment that is not a text', 'software_install', { deploymentId: 7 }],
  ])('is null for %s', (_name, type, payload) => {
    expect(deploymentIdOfInstall({ type, payload })).toBeNull();
  });
});

describe('lockInstallRowsOfCommands', () => {
  it('asks the database nothing for no command', async () => {
    const select = vi.fn();
    expect((await lockInstallRowsOfCommands({ select } as never, [])).size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });
});
