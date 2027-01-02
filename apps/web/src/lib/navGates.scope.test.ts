/** Who sees what by scope, over every entry of the menu, the settings page, the palette and the Integrations page. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/authScope', async (original) => ({
  ...(await original<typeof import('@/lib/authScope')>()),
  registerOrgIdProvider: vi.fn(),
}));

import { FEATURE_MATURITY, type FeatureKey } from '@breeze/shared';
import { footerNav, navSections, topLevelNav } from '../components/layout/Sidebar';
import { isNavGateVisible, type NavGate, type NavGateContext } from './navGates';
import { allPaletteEntries } from './paletteIndex';
import { INTEGRATION_GATES } from './palettePages';
import { SETTINGS_CATALOG } from './settingsCatalog';

const ENTRIES: ReadonlyArray<{ of: string; gate: NavGate }> = [
  ...[...topLevelNav, ...footerNav, ...navSections, ...navSections.flatMap((section) => section.items)]
    .map((item) => ({ of: `menu ${(item as { href?: string }).href ?? 'section'}`, gate: item as NavGate })),
  ...SETTINGS_CATALOG.map((entry) => ({ of: `settings ${entry.href}`, gate: entry })),
  ...allPaletteEntries().map((entry) => ({ of: `palette ${entry.href}`, gate: entry.gate })),
  ...Object.entries(INTEGRATION_GATES).map(([hash, gate]) => ({ of: `integrations #${hash}`, gate: gate as NavGate })),
];

/** Everything on and granted: only the scope and the reach of the person decide. */
const viewer = (scope: string | null, canManagePartnerWide: boolean): NavGateContext => ({
  isPlatformAdmin: true, permissions: [{ resource: '*', action: '*' }], getScope: () => scope, canManagePartnerWide,
  autopayEnabled: true, toolSourcesEnabled: true, flowsEnabled: true, aiOperatorTasksEnabled: true, preAssignmentEnabled: true,
  vendorUpdatesEnabled: true, alertCorrelationEnabled: true, aiForOfficeEnabled: true, wispEnabled: true,
  serviceManagementMode: 'native', holdingAreaTriage: true, previewFeatures: Object.keys(FEATURE_MATURITY) as FeatureKey[],
  loadedExtensions: ENTRIES.flatMap(({ gate }) => gate.requiresExtension ?? []),
});
const seenBy = (scope: string | null, all: boolean) => ENTRIES.filter(({ gate }) => isNavGateVisible(gate, viewer(scope, all))).map(({ of }) => of);

/** The answer of the menu before system scope counted as partner, written out. */
const before = (scope: string | null, all: boolean) => ENTRIES.filter(({ gate }) =>
  !(gate.partnerScopeOnly && scope !== null && scope !== 'partner')
  && !(gate.requiresPartnerWideAdmin && !all)
  && !(gate.refusesLimitedPartnerUser && !all && scope === 'partner')).map(({ of }) => of);

describe('what a scope sees of every entry', () => {
  it('has entries of each kind to walk', () => {
    for (const kind of ['menu', 'settings', 'palette', 'integrations']) {
      expect(ENTRIES.some(({ of, gate }) => of.startsWith(kind) && gate.partnerScopeOnly), kind).toBe(true);
    }
    expect(ENTRIES.some(({ gate }) => gate.refusesLimitedPartnerUser)).toBe(true);
  });

  it.each([
    ['a partner', 'partner', true],
    ['a partner of some organizations', 'partner', false],
    ['an organization', 'organization', false],
    ['a token that says nothing', null, false],
  ] as const)('%s sees what it saw', (_who, scope, all) => {
    expect(seenBy(scope, all)).toEqual(before(scope, all));
  });

  it('the system sees what a partner sees', () => {
    expect(seenBy('system', true)).toEqual(seenBy('partner', true));
    expect(seenBy('system', false)).toEqual(seenBy('partner', false));
    expect(seenBy('system', true)).not.toEqual(before('system', true));
  });
});
