import { describe, expect, it } from 'vitest';
import { isOrgSettingsSection, mergeSettingsPatch } from './orgSettingsSections';

describe('mergeSettingsPatch', () => {
  it('changes only the fields it names, at any depth', () => {
    expect(mergeSettingsPatch(
      { minLength: 12, allowedMethods: { totp: true, sms: false } },
      { allowedMethods: { sms: true }, maxSessions: 5 },
    )).toEqual({ minLength: 12, allowedMethods: { totp: true, sms: true }, maxSessions: 5 });
  });

  it('null removes a field, and a block that this empties goes with it', () => {
    expect(mergeSettingsPatch({ a: 1, b: { c: true } }, { b: { c: null } })).toEqual({ a: 1 });
    expect(mergeSettingsPatch({ b: { c: true } }, { b: { c: null } })).toBeUndefined();
    expect(mergeSettingsPatch(undefined, { a: null })).toBeUndefined();
  });

  it('replaces lists and scalars whole, and leaves its inputs alone', () => {
    const stored = { webhooks: ['a', 'b'] };
    expect(mergeSettingsPatch(stored, { webhooks: ['b'] })).toEqual({ webhooks: ['b'] });
    expect(stored).toEqual({ webhooks: ['a', 'b'] });
  });

  it('starts from nothing when the stored section is no object', () => {
    expect(mergeSettingsPatch('broken', { a: 1 })).toEqual({ a: 1 });
    expect(mergeSettingsPatch(['x'], { a: 1 })).toEqual({ a: 1 });
  });

  it('never reaches a prototype', () => {
    const merged = mergeSettingsPatch({}, JSON.parse('{"__proto__":{"admin":true}}'));
    expect((merged as { admin?: boolean }).admin).toBeUndefined();
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });
});

describe('isOrgSettingsSection', () => {
  it('knows the sections of the settings cards and nothing else', () => {
    for (const section of ['security', 'notifications', 'defaults', 'aiApprovals', 'ml', 'branding']) {
      expect(isOrgSettingsSection(section)).toBe(true);
    }
    for (const section of ['flows', 'logForwarding', 'mtls', 'helper', 'archivePriorStatus', 'constructor', '__proto__', '']) {
      expect(isOrgSettingsSection(section)).toBe(false);
    }
  });
});
