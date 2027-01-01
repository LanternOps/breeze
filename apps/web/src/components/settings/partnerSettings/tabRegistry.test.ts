import { describe, it, expect } from 'vitest';
import en from '../../../locales/en/settings.json';
import { ALL_TABS, TAB_BY_KEY, TAB_GROUPS, tabFromHash, visibleTabGroups } from './tabRegistry';

describe('partner settings tab registry', () => {
  it('groups and order match spec §4.3', () => {
    expect(TAB_GROUPS.map(g => g.id)).toEqual(['company', 'devices', 'security', 'communications', 'ai', 'branding']);
    expect(Object.fromEntries(TAB_GROUPS.map(g => [g.id, g.tabs.map(t => t.key)]))).toEqual({
      company: ['company', 'regional', 'modules'],
      devices: ['defaults', 'eventLogs', 'remoteAccess', 'knownGuests'],
      security: ['security', 'callerVerification'],
      communications: ['notifications', 'emailTemplates', 'sendingDomains', 'ticketing'],
      ai: ['aiProvider', 'aiFeatures', 'aiBudgets', 'aiApprovals'],
      branding: ['branding', 'loginBranding', 'trustCenter', 'customerPortal'],
    });
    expect(ALL_TABS).toHaveLength(21);
  });

  it('tab registered in the branding group with hash customer-portal', () => {
    expect(TAB_GROUPS.find(g => g.id === 'branding')!.tabs.map(t => t.key)).toContain('customerPortal');
    expect(tabFromHash('customer-portal')).toBe('customerPortal');
    expect(TAB_BY_KEY.customerPortal.hash).toBe('customer-portal');
    expect(TAB_BY_KEY.customerPortal.kind).toBe('panel');
  });

  it('hash aliases', () => {
    expect(tabFromHash('#eventLogs')).toBe('eventLogs');
    expect(tabFromHash('event-logs')).toBe('eventLogs');
    expect(tabFromHash('ai-models')).toBe('aiProvider');
    expect(tabFromHash('#approval-security')).toBe('security');
    expect(tabFromHash('caller-verification')).toBe('callerVerification');
    expect(tabFromHash('known-guests')).toBe('knownGuests');
    expect(tabFromHash('ticketing')).toBe('ticketing');
    expect(tabFromHash('nope')).toBeNull();
  });

  it('ticketing is a link; every other tab is a panel', () => {
    expect(TAB_BY_KEY.ticketing.kind).toBe('link');
    expect(TAB_BY_KEY.ticketing.href).toBe('/settings/ticketing');
    expect(ALL_TABS.filter(t => t.key !== 'ticketing').every(t => t.kind === 'panel')).toBe(true);
  });

  it('visibility hides gated tabs from the rail but not from hash resolution', () => {
    const keys = visibleTabGroups({ sendingDomains: false, callerVerification: false }).flatMap(g => g.tabs.map(t => t.key));
    expect(keys).not.toContain('sendingDomains');
    expect(keys).not.toContain('callerVerification');
    expect(keys).toHaveLength(19);
    expect(tabFromHash('sending-domains')).toBe('sendingDomains');
    expect(tabFromHash('caller-verification')).toBe('callerVerification');
    const all = visibleTabGroups({ sendingDomains: true, callerVerification: true }).flatMap(g => g.tabs);
    expect(all).toHaveLength(21);
  });

  it('blurbs match fields (§4.4)', () => {
    const page = (en as unknown as { partnerSettingsPage: { groups: Record<string, string>; tabs: Record<string, { label: string; description: string }> } }).partnerSettingsPage;
    expect(page.tabs.eventLogs.description).not.toMatch(/retention/i);
    expect(page.tabs.notifications.description).not.toMatch(/webhook/i);
    expect(page.tabs.eventLogs.description).toBe('Forward device event logs to Elasticsearch');
    expect(page.tabs.notifications.description).toBe('Sender address, SMTP, Slack and Pushover defaults');
    for (const g of TAB_GROUPS) {
      const key = g.label.replace('partnerSettingsPage.groups.', '');
      expect(page.groups[key], `group ${g.id}`).toBeTruthy();
    }
    for (const t of ALL_TABS) {
      const key = t.key;
      expect(page.tabs[key]?.label, `${key}.label`).toBeTruthy();
      expect(page.tabs[key]?.description, `${key}.description`).toBeTruthy();
      expect(t.label).toBe(`partnerSettingsPage.tabs.${key}.label`);
      expect(t.description).toBe(`partnerSettingsPage.tabs.${key}.description`);
    }
    expect(page.groups.devices).toBe('Devices & agents');
    expect(page.groups.ai).toBe('AI');
  });
});

describe('per-tab enforced flag is gone (#9790 W4, spec §5.1)', () => {
  it('TabDef has no enforced key: enforcement is per field, from the catalog', () => {
    // @ts-expect-error -- `enforced` was removed from TabDef; per-field badges replace it.
    expect(TAB_BY_KEY.defaults.enforced).toBeUndefined();
    expect(ALL_TABS.filter(t => 'enforced' in t).map(t => t.key)).toEqual([]);
  });

  it('drops a tab whose feature is hidden and not previewed; keeps beta tabs', () => {
    const fixture = [
      {
        ...TAB_GROUPS[0]!,
        tabs: [
          { ...TAB_GROUPS[0]!.tabs[0]!, key: 'company' as const, feature: 'asset_circuits' as const },
          { ...TAB_GROUPS[0]!.tabs[1]!, key: 'regional' as const, feature: 'pam' as const },
        ],
      },
    ];
    const keys = (previewFeatures?: readonly string[]) =>
      visibleTabGroups({ sendingDomains: true, callerVerification: true, previewFeatures }, fixture).flatMap(g => g.tabs.map(t => t.key));
    expect(keys()).toEqual(['regional']);
    expect(keys([])).toEqual(['regional']);
    expect(keys(['asset_circuits'])).toEqual(['company', 'regional']);
  });
});
