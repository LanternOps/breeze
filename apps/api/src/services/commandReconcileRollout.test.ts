import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMMAND_RECONCILE_ENV,
  COMMAND_RECONCILE_ORG_IDS_ENV,
  commandReconcileEnabledForOrg,
  commandReconcileStage,
  resetCommandReconcileWarningsForTests,
} from './commandReconcileRollout';

const LISTED = '11111111-aaaa-4111-8111-111111111111';
const OTHER = '22222222-bbbb-4222-8222-222222222222';

describe('command reconcile rollout (#14621)', () => {
  beforeEach(() => {
    resetCommandReconcileWarningsForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('blank or missing COMMAND_RECONCILE reads off', () => {
    for (const env of [{}, { [COMMAND_RECONCILE_ENV]: '' }, { [COMMAND_RECONCILE_ENV]: '   ' }]) {
      const full = { ...env, [COMMAND_RECONCILE_ORG_IDS_ENV]: LISTED };
      expect(commandReconcileStage(full)).toBe('off');
      expect(commandReconcileEnabledForOrg(LISTED, full)).toBe(false);
    }
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('canary enables only listed organizations', () => {
    const env = {
      [COMMAND_RECONCILE_ENV]: ' Canary ',
      [COMMAND_RECONCILE_ORG_IDS_ENV]: ` ${LISTED.toUpperCase()} ,`,
    };
    expect(commandReconcileStage(env)).toBe('canary');
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(true);
    expect(commandReconcileEnabledForOrg(OTHER, env)).toBe(false);
    expect(commandReconcileEnabledForOrg(null, env)).toBe(false);
    expect(commandReconcileEnabledForOrg(undefined, env)).toBe(false);
    expect(commandReconcileEnabledForOrg(LISTED, { [COMMAND_RECONCILE_ENV]: 'canary' })).toBe(false);
  });

  it('a non-UUID entry in COMMAND_RECONCILE_ORG_IDS is ignored with one warning', () => {
    const env = {
      [COMMAND_RECONCILE_ENV]: 'canary',
      [COMMAND_RECONCILE_ORG_IDS_ENV]: `${'x'.repeat(200)},${LISTED}`,
    };
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(true);
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(true);
    expect(commandReconcileEnabledForOrg('x'.repeat(200), env)).toBe(false);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0]?.[0]).not.toContain('x'.repeat(65));
  });

  it('on enables every organization and ignores the list', () => {
    const env = { [COMMAND_RECONCILE_ENV]: 'on', [COMMAND_RECONCILE_ORG_IDS_ENV]: 'not-a-uuid' };
    expect(commandReconcileStage(env)).toBe('on');
    expect(commandReconcileEnabledForOrg(OTHER, env)).toBe(true);
    expect(commandReconcileEnabledForOrg(null, env)).toBe(true);
    expect(commandReconcileEnabledForOrg(undefined, env)).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('a typo reads off at runtime with one warning', () => {
    const env = { [COMMAND_RECONCILE_ENV]: 'onn' };
    expect(commandReconcileStage(env)).toBe('off');
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(false);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('the environment is read on every call', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(false);
    env[COMMAND_RECONCILE_ENV] = 'canary';
    env[COMMAND_RECONCILE_ORG_IDS_ENV] = LISTED;
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(true);
    env[COMMAND_RECONCILE_ENV] = 'off';
    expect(commandReconcileEnabledForOrg(LISTED, env)).toBe(false);
  });
});
