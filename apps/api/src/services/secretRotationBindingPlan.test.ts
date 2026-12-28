import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

import { bindingFlagRefusal, bindingUpgradePlan, formatBindingUpgradePlan } from './secretRotationBindingUpgrade';

const originalFlag = process.env.ENABLE_AAD_V3;

describe('the binding upgrade plan the script prints and enforces', () => {
  afterEach(() => {
    if (originalFlag === undefined) delete process.env.ENABLE_AAD_V3;
    else process.env.ENABLE_AAD_V3 = originalFlag;
  });

  it('names the columns it will and will not upgrade', () => {
    process.env.ENABLE_AAD_V3 = 'true';
    const plan = bindingUpgradePlan();
    expect(plan.flagOn).toBe(true);
    expect(plan.keepUnbound).toEqual(expect.arrayContaining([
      'stripe_connect_accounts.api_key',
      'stripe_connect_credentials.api_key',
      'huntress_integrations.api_key_encrypted',
      'accounting_connections.realm_id_encrypted',
      'accounting_connections.access_token_encrypted',
      'accounting_connections.refresh_token_encrypted',
    ]));
    expect(plan.upgrade).toContain('m365_connections.client_secret');
    expect(plan.upgrade).not.toContain('stripe_connect_credentials.api_key');
    expect(plan.alwaysBound).toContain('huntress_integrations.account_key_encrypted');
    const text = formatBindingUpgradePlan(plan).join('\n');
    expect(text).toMatch(/will not upgrade[\s\S]*\n  stripe_connect_credentials\.api_key\n[\s\S]*already bound/);
    expect(text.indexOf('  m365_connections.client_secret')).toBeLessThan(text.indexOf('will not upgrade'));
  });

  it('refuses the flag unless the operator allows the upgrade explicitly', () => {
    process.env.ENABLE_AAD_V3 = 'true';
    expect(bindingFlagRefusal(bindingUpgradePlan(), false)).toMatch(/--allow-binding-upgrade/);
    expect(bindingFlagRefusal(bindingUpgradePlan(), true)).toBeNull();
    delete process.env.ENABLE_AAD_V3;
    expect(bindingFlagRefusal(bindingUpgradePlan(), false)).toBeNull();
  });
});
