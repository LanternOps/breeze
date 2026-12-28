import { describe, it, expect } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { configPolicyRemoteAccessSettings } from './configurationPolicies';

// A signed-in user who does not answer the consent prompt blocks the session by
// default; proceeding is an opt-in. The column default must agree with the
// service validator and the web form (see the matching migration).
describe('config_policy_remote_access_settings defaults', () => {
  it('defaults the no-answer behaviour to block', () => {
    const column = getTableConfig(configPolicyRemoteAccessSettings).columns.find(
      (c) => c.name === 'consent_unavailable_behavior',
    );
    expect(column?.default).toBe('block');
  });
});
