import { describe, expect, it, vi } from 'vitest';

// A fixture Partner Settings tab owned by a hidden feature (no real tab carries
// one yet); the rule under test is the filter, not the registry contents.
vi.mock('../components/settings/partnerSettings/tabRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/settings/partnerSettings/tabRegistry')>();
  const base = actual.ALL_TABS.find((t) => t.key === 'company')!;
  return {
    ...actual,
    ALL_TABS: [
      ...actual.ALL_TABS,
      { ...base, hash: 'circuit-fixture', label: 'circuitFixture', feature: 'asset_circuits' },
    ],
  };
});

import { searchNavPages, searchPartnerSettingsTabs } from './paletteIndex';
import type { NavGateContext } from './navGates';

const ctx = (over: Partial<NavGateContext> = {}): NavGateContext => ({
  isPlatformAdmin: true,
  permissions: [{ resource: '*', action: '*' }] as unknown as NavGateContext['permissions'],
  getScope: () => 'partner',
  toolSourcesEnabled: true,
  flowsEnabled: true,
  wispEnabled: true,
  aiForOfficeEnabled: true,
  serviceManagementMode: 'native',
  ...over,
});
const translate = (_key: string, fallback: string) => fallback;

describe('palette index — feature maturity', () => {
  it('never offers a hidden page unless the server previews it', () => {
    const hrefs = (c: NavGateContext) => searchNavPages('cloud backup', c, translate).map((h) => h.href);
    expect(hrefs(ctx())).not.toContain('/c2c');
    expect(hrefs(ctx({ previewFeatures: [] }))).not.toContain('/c2c');
    expect(hrefs(ctx({ previewFeatures: ['c2c_backup'] }))).toContain('/c2c');
  });

  it('previewing lifts maturity only: the page still needs its permission', () => {
    const noBackup = ctx({
      isPlatformAdmin: false,
      permissions: [{ resource: 'devices', action: 'read' }] as unknown as NavGateContext['permissions'],
      previewFeatures: ['c2c_backup'],
    });
    expect(searchNavPages('cloud backup', noBackup, translate).map((h) => h.href)).not.toContain('/c2c');
  });

  it('still offers beta pages without /config', () => {
    expect(searchNavPages('disaster', ctx(), translate).map((h) => h.href)).toContain('/dr');
  });

  it('skips a Partner Settings tab owned by a hidden feature unless previewed', () => {
    const hrefs = (c: NavGateContext) => searchPartnerSettingsTabs('company', c, translate).map((h) => h.href);
    expect(hrefs(ctx())).toContain('/settings/partner#company');
    expect(hrefs(ctx())).not.toContain('/settings/partner#circuit-fixture');
    expect(hrefs(ctx({ previewFeatures: ['asset_circuits'] }))).toContain('/settings/partner#circuit-fixture');
  });
});
