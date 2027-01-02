import { describe, expect, it } from 'vitest';
import { navSections, topLevelNav } from '../components/layout/Sidebar';
import { ALL_TABS } from '../components/settings/partnerSettings/tabRegistry';
import { isNavEntryVisible, searchNavPages, searchPalette, searchPartnerSettingsTabs } from './paletteIndex';
import { navItemHref, type NavGateContext } from './navGates';
import { isHiddenFeatureKey } from '@breeze/shared';

const allPerms = [{ resource: '*', action: '*' }] as unknown as NavGateContext['permissions'];
const ctx = (over: Partial<NavGateContext> = {}): NavGateContext => ({
  isPlatformAdmin: false,
  permissions: allPerms,
  getScope: () => 'partner',
  toolSourcesEnabled: true,
  flowsEnabled: true,
  wispEnabled: true,
  aiForOfficeEnabled: false,
  serviceManagementMode: 'native',
  ...over,
});
const translate = (_key: string, fallback: string) => fallback;
const hrefs = (q: string, c = ctx({ isPlatformAdmin: true })) => searchNavPages(q, c, translate).map((h) => h.href);
const tabHrefs = (q: string, c = ctx(), t = translate) =>
  searchPartnerSettingsTabs(q, c, t).map((h) => h.href);

describe('searchNavPages: renamed pages stay findable by their old names', () => {
  it.each([
    ['ai risk', '/ai-risk'],
    ['incident response', '/incidents'],
    ['security incidents', '/incidents'],
  ])('finds %s -> %s', (query, href) => {
    expect(hrefs(query)).toContain(href);
  });
});

// Saved filters and saved views became device groups (#13184, spec §4.1):
// the words people used for them find the Device groups page.
describe('searchNavPages: device groups answer to the retired saved-filter words', () => {
  it.each(['filter', 'filters', 'saved filter', 'view', 'saved view', 'saved search', 'collection'])(
    'finds Device groups for "%s"',
    (query) => {
      expect(hrefs(query)).toContain('/devices/groups');
    },
  );
});

describe('searchNavPages: views of a page that have an address of their own', () => {
  it.each([
    ['signed agreements', '/agreements/signed', 'agreements'],
    ['awaiting signature', '/agreements/signed#status=pending', 'agreements'],
    ['currency mismatches', '/contracts#tab=currency-mismatches', 'contracts'],
  ])('finds "%s" at %s, only for who may open the page', (query, href, resource) => {
    expect(hrefs(query)).toContain(href);
    const without = [{ resource: 'devices', action: 'read' }] as unknown as NavGateContext['permissions'];
    expect(hrefs(query, ctx({ permissions: without })), resource).not.toContain(href);
    expect(hrefs(query, ctx({ serviceManagementMode: 'external' }))).not.toContain(href);
  });
});

describe('searchNavPages: agreements', () => {
  it('"awaiting signature" opens those that wait, not the signed ones', () => {
    expect(hrefs('awaiting signature')).toContain('/agreements/signed#status=pending');
    expect(hrefs('awaiting signature')).not.toContain('/agreements/signed');
  });
});

describe('searchNavPages: sites', () => {
  it.each(['sites', 'locations', 'branches'])('finds the list of sites for "%s" at its own address', (query) => {
    expect(hrefs(query)).toContain('/sites');
  });

  it('offers the list once', () => {
    const { pages, settings } = searchPalette('sites', ctx(), translate);
    expect([...pages, ...settings].filter((hit) => hit.title === 'Sites').map((hit) => hit.href)).toEqual(['/sites']);
  });
});

describe('searchNavPages: autopay', () => {
  it.each(['autopay', 'automatic payment', 'direct debit'])('finds the page for "%s" once autopay is known to be on', (query) => {
    expect(hrefs(query, ctx({ autopayEnabled: true }))).toContain('/billing/autopay');
    expect(hrefs(query)).not.toContain('/billing/autopay');
  });
});

describe('searchNavPages (#12210)', () => {
  it('finds every top-level nav item by its own name', () => {
    for (const item of topLevelNav.filter((i) => !i.requiresAutopay && !i.requiresPreAssignment)) {
      expect(hrefs(item.name), item.name).toContain(item.hrefWhenFlows ?? item.href);
    }
  });

  it('finds the Jobs tab for "job" / "jobs", landing on /jobs with Flows on or off (#12498)', () => {
    for (const q of ['jobs', 'job']) {
      expect(hrefs(q), q).toContain('/jobs');
      expect(hrefs(q, ctx({ flowsEnabled: false })), q).toContain('/jobs');
    }
  });

  it('a partial "jo" does not hijack Automations to /jobs when Flows is on', () => {
    expect(hrefs('jo')).not.toContain('/jobs');
  });

  it('finds Automations at /flows when Flows is on and /jobs when it is off', () => {
    expect(hrefs('automations')).toContain('/flows');
    expect(hrefs('automations')).not.toContain('/jobs');
    expect(hrefs('automations', ctx({ flowsEnabled: false }))).toContain('/jobs');
    expect(hrefs('automations', ctx({ flowsEnabled: false }))).not.toContain('/flows');
  });

  it('merges the Jobs and Flows synonyms under the one entry', () => {
    expect(hrefs('cron')).toContain('/flows');
    expect(hrefs('workflow')).toContain('/flows');
    expect(hrefs('cron', ctx({ flowsEnabled: false }))).toContain('/jobs');
    // Flow synonyms are not offered when Flows is off.
    expect(hrefs('workflow', ctx({ flowsEnabled: false }))).not.toContain('/jobs');
  });

  it('finds every visible sidebar section item by its own name', () => {
    for (const s of navSections) {
      for (const item of s.items.filter(
        // Hidden-feature entries are offered only when previewed (paletteIndex.maturity.test.ts).
        (i) => !i.requiresAutopay && !i.requiresPreAssignment && !i.requiresAiForOffice && !i.requiresAiOperatorTasks && !isHiddenFeatureKey(i.feature),
      )) {
        expect(hrefs(item.name), `${s.id}/${item.name}`).toContain(navItemHref(item, true));
      }
    }
  });

  it('still finds the Settings page, which sits at the foot of the menu', () => {
    expect(hrefs('settings')).toContain('/settings');
    expect(isNavEntryVisible('/settings', ctx())).toBe(true);
  });

  it.each([
    ['helpdesk', '/tickets'],
    ['updates', '/patches'],
    ['privileged', '/pam'],
    ['automation', '/flows'],
    ['logs', '/logs'],
    ['snmp', '/monitoring'],
    ['network monitoring', '/monitoring'],
  ])('synonym "%s" finds %s', (q, href) => {
    expect(hrefs(q)).toContain(href);
  });

  it('hides pages the user lacks permission for (same gate as the sidebar)', () => {
    const none = ctx({ permissions: [] });
    expect(hrefs('patches', none)).not.toContain('/patches');
    expect(hrefs('helpdesk', none)).not.toContain('/tickets');
    expect(hrefs('privileged', none)).not.toContain('/pam');
  });

  it.each(['quarantine', 'approve device', 'blocked device'])('finds Quarantined Devices for "%s", only for who may approve a device', (query) => {
    const may = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
    expect(hrefs(query, ctx({ permissions: may }))[0]).toBe('/admin/quarantined');
    expect(hrefs(query, ctx({ permissions: may.slice(0, 1) }))).not.toContain('/admin/quarantined');
  });

  it('offers Quarantined Devices once to those who may approve a device, in an organization too', () => {
    const may = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
    for (const over of [{ permissions: may }, { permissions: may, getScope: () => 'organization' }, { isPlatformAdmin: true }]) {
      expect(hrefs('quarantined devices', ctx(over)).filter((href) => href === '/admin/quarantined')).toHaveLength(1);
    }
    expect(hrefs('quarantined devices', ctx({ isPlatformAdmin: false, permissions: may.slice(0, 1) }))).not.toContain('/admin/quarantined');
  });

  it('hides partner-only pages for org-scoped users, and service desk when module off', () => {
    expect(hrefs('invoices', ctx({ getScope: () => 'organization' }))).not.toContain('/billing/invoices');
    expect(hrefs('tickets', ctx({ serviceManagementMode: 'off' }))).not.toContain('/tickets');
  });

  it('never lists a flag-gated page whose flag is off', () => {
    expect(hrefs('flows', ctx({ flowsEnabled: false }))).not.toContain('/flows');
  });

  it('returns nothing for a blank query', () => {
    expect(searchNavPages('  ', ctx(), translate)).toEqual([]);
  });
});

describe('searchPartnerSettingsTabs (#12216)', () => {
  it('finds Branding, Email templates and Notifications by title', () => {
    expect(tabHrefs('branding')).toContain('/settings/partner#branding');
    expect(tabHrefs('email templates')).toContain('/settings/partner#email-templates');
    expect(tabHrefs('notifications')).toContain('/settings/partner#notifications');
  });

  it('every panel section is findable by its own (translated) title', () => {
    const t = (key: string, fallback: string) => {
      const m = /partnerSettingsPage\.tabs\.(\w+)\.label$/.exec(key);
      return m ? `Title ${m[1]}` : fallback;
    };
    const gated = new Set(['sendingDomains', 'callerVerification']);
    for (const tab of ALL_TABS.filter((x) => x.kind === 'panel' && !gated.has(x.key))) {
      expect(tabHrefs(`Title ${tab.key}`, ctx(), t), tab.key).toContain(`/settings/partner#${tab.hash}`);
    }
  });

  it("searching 'session recording' finds no partner settings tab", () => {
    expect(tabHrefs('session recording')).toEqual([]);
  });

  it('is hidden for org-scoped users (partner settings are partner-only)', () => {
    expect(tabHrefs('branding', ctx({ getScope: () => 'organization' }))).toEqual([]);
  });
});

describe('isNavEntryVisible (#12752)', () => {
  it('follows the entry permission and its section module', () => {
    expect(isNavEntryVisible('/tickets', ctx())).toBe(true);
    expect(isNavEntryVisible('/tickets', ctx({ permissions: [] }))).toBe(false);
    expect(isNavEntryVisible('/tickets', ctx({ permissions: undefined }))).toBe(false);
    expect(isNavEntryVisible('/tickets', ctx({ serviceManagementMode: 'external' }))).toBe(false);
  });

  it('is false for an href the nav does not have', () => {
    expect(isNavEntryVisible('/no-such-page', ctx())).toBe(false);
  });
});

describe('searchNavPages: AI pages without a sidebar entry of their own', () => {
  it.each([
    ['fix memory', '/ai-agents/fix-memory'],
    ['fleet design', '/ai-agents/fleet-design'],
  ])('finds "%s"', (query, href) => {
    expect(hrefs(query)).toContain(href);
    expect(hrefs(query, ctx({ permissions: [] }))).not.toContain(href);
  });

  it('finds the AI tasks only while the server has them on', () => {
    expect(hrefs('ai tasks', ctx({ aiOperatorTasksEnabled: true }))).toContain('/operator');
    expect(hrefs('ai tasks', ctx({ aiOperatorTasksEnabled: true, permissions: [] }))).not.toContain('/operator');
    expect(hrefs('ai tasks')).not.toContain('/operator');
  });

  it.each([
    ['runs', '/ai-agents/runs'],
    ['impact', '/ai-agents/impact'],
    ['breeze ai', '/ai/chat'],
  ])('finds "%s"', (query, href) => {
    expect(hrefs(query)).toContain(href);
  });
});
