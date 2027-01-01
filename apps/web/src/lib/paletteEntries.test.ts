import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONFIG_FEATURE_TYPES, patchOutcomesReleased } from '@breeze/shared';
import { CIS_TABS } from '../components/cisHardening/useCisList';
import { DISCOVERY_TABS } from '../components/discovery/discoveryHash';
import { DNS_TABS } from '../components/dnsSecurity/dnsView';
import { MONITORING_TABS } from '../components/monitoring/monitoringHash';
import { PAM_TABS } from '../components/pam/pamTabs';
import { PATCHES_TABS } from '../components/patches/patchesHash';
import { allPaletteEntries, type PaletteEntry } from './paletteIndex';
import { PAGE_NAME_KEYS, PALETTE_RECORDS, PALETTE_VIEWS, SETTINGS_KEYWORDS } from './palettePages';
import { SETTINGS_CATALOG } from './settingsCatalog';

/**
 * Walks every address that Cmd+K can open (#14905): it has a page, the page
 * reads the tab, and an entry is gated where its page is. Tabs are read from
 * the page's own list, as an export or, where the list is private, as source.
 */
const SRC = join(process.cwd(), 'src');
const source = (file: string) => readFileSync(join(SRC, file), 'utf8');
const quoted = (text: string) => [...text.matchAll(/['"]([\w-]+)['"]/g)].map((m) => m[1]!);
const ids = (text: string) => [...text.matchAll(/\b(?:id|key|hash): ?['"]([\w-]+)['"]/g)].map((m) => m[1]!);

/** The text of `const <name> … ;` in a page's source. */
function declared(file: string, name: string): string {
  const text = source(file);
  const start = text.search(new RegExp(`const ${name}\\b`));
  if (start < 0) throw new Error(`${file} has no list "${name}" any more`);
  const from = text.indexOf('= [', start);
  return text.slice(from, text.indexOf('];', from) + 1 || text.indexOf('] as const', from) + 1);
}

/** What a page reads behind `#` (or `#tab=`, `?tab=`), by its route. */
const PAGE_TAB_KEYS: Readonly<Record<string, readonly string[]>> = {
  '/devices/unassigned': /DEPLOY_KEYS_TAB\b[^\n]*'deploy-keys'/.test(source('components/devices/UnassignedDevicesPage.tsx')) ? ['deploy-keys'] : [],
  '/contracts': source('components/contracts/ContractsTabs.tsx').includes("'currency-mismatches'") ? ['currency-mismatches'] : [],
  '/agreements/signed': quoted(declared('components/agreements/SignedAgreementsPage.tsx', 'STATUS_VIEWS')),
  '/patches': PATCHES_TABS,
  '/software': /\btab: "deployments"/.test(source('components/software/SoftwareCatalog.tsx')) ? ['deployments'] : [],
  '/monitoring': MONITORING_TABS,
  '/discovery': DISCOVERY_TABS,
  '/cis-hardening': CIS_TABS,
  '/dns-security': DNS_TABS,
  '/pam': PAM_TABS,
  '/sensitive-data': ids(declared('components/sensitiveData/SensitiveDataPage.tsx', 'TABS')),
  '/audit-baselines': ids(declared('components/auditBaselines/AuditBaselinesPage.tsx', 'tabs')),
  '/backup': quoted(declared('components/backup/BackupTabStrip.tsx', 'ALL_TABS')),
  '/ai-risk': ids(declared('components/ai-risk/AiRiskDashboard.tsx', 'TABS')),
  '/operator': quoted(declared('components/aiOperator/OperatorWorkspace.tsx', 'TABS')),
  '/admin/system': quoted(source('components/admin/system/SystemPage.tsx')),
  '/integrations': [
    ...['tabs', 'securitySubTabs', 'cloudTenantsSubTabs', 'distributorSubTabs']
      .flatMap((list) => ids(declared('components/integrations/IntegrationsPage.tsx', list))),
    ...(/['"]stripe['"]/.test(source('components/integrations/IntegrationsPage.tsx')) ? ['stripe'] : []),
  ],
  '/settings/ticketing': quoted(declared('components/settings/TicketingSettingsTabs.tsx', 'TICKETING_HUB_TABS')),
  '/settings/billing': quoted(declared('components/billing/PartnerBillingSettingsPage.tsx', 'BILLING_TABS')),
  '/settings/partner': ids(source('components/settings/partnerSettings/tabRegistry.ts')),
};

/** The tabs of each record page, by its list. */
const RECORD_TAB_KEYS: Readonly<Record<string, readonly string[]>> = {
  '/devices': quoted(declared('components/devices/DeviceDetails.tsx', 'VALID_TABS')),
  '/configuration-policies': CONFIG_FEATURE_TYPES,
  '/audit-baselines': ids(source('components/auditBaselines/BaselineDetailPage.tsx')),
  '/organizations': ids(source('components/settings/OrgSettingsPage.tsx')),
};

const routeOf = (href: string) => href.split(/[?#]/)[0]!;
/** Pages that write their tab as `#tab=`, `#status=` or `?tab=`; all others as `#<tab>`. */
const TAB_FORM: Readonly<Record<string, string>> = { '/agreements/signed': '#status=', '/contracts': '#tab=', '/operator': '#tab=', '/admin/system': '?tab=' };
function tabOf(href: string): string | undefined {
  const rest = href.slice(routeOf(href).length);
  const form = TAB_FORM[routeOf(href)] ?? '#';
  // In another form the page reads nothing: hand back the text as it stands.
  return rest === '' ? undefined : rest.startsWith(form) ? rest.slice(form.length) : rest;
}

function pageFile(route: string): string | null {
  const base = `pages${route === '/' ? '/index' : route}`;
  return [`${base}.astro`, `${base}/index.astro`].find((file) => existsSync(join(SRC, file))) ?? null;
}

const LISTED = allPaletteEntries().filter((entry) => !PALETTE_VIEWS.some((view) => view.href === entry.href));
const listedAt = (route: string) => LISTED.find((entry) => routeOf(entry.href) === route && entry.parent === undefined);
const hasGate = (entry: PaletteEntry | undefined): boolean =>
  entry !== undefined && Object.entries(entry.gate).some(([key, value]) =>
    /^(requires|required|feature$|platformAdminOnly|partnerScopeOnly|refuses|lockedWhenWispOff)/.test(key) && value !== undefined);
const showsParent = (entry: PaletteEntry) => entry.parent !== undefined && LISTED.some((listed) => listed.href === entry.parent);

/** Pages of the signed-in person: every user may open them. */
const OWN_ACCOUNT = /^\/account\//;

/** What is wrong with one entry; empty when it opens what it says. */
function problems(entry: PaletteEntry): string[] {
  const found: string[] = [];
  const route = routeOf(entry.href);
  // Pages of an extension are drawn by one catch-all page.
  const file = pageFile(route) ?? (entry.gate.requiresExtension ? 'pages/extensions/[name]/[...path].astro' : null);
  if (!file) return [`${entry.href}: no page at ${route}`];
  const page = source(file);
  // A menu entry may stand on an old address; what this list adds may not.
  if (entry.parent !== undefined && /Astro\.redirect\(/.test(page)) found.push(`${entry.href}: the page only redirects`);

  const tab = tabOf(entry.href);
  if (tab !== undefined && !(PAGE_TAB_KEYS[route] ?? []).includes(tab)) found.push(`${entry.href}: the page reads no tab "${tab}"`);

  if (entry.parent !== undefined && !showsParent(entry)) found.push(`${entry.href}: its parent ${entry.parent} is no entry`);
  const parent = LISTED.find((listed) => listed.href === entry.parent);

  // The page's own entry, or the nearest page above it, says who may open it.
  let above = route;
  while (above && !listedAt(above)) above = above.slice(0, above.lastIndexOf('/'));
  const owner = above ? listedAt(above) : undefined;
  if (hasGate(owner) && !hasGate(entry) && !hasGate(parent)) found.push(`${entry.href}: ${above} has a gate, the entry has none`);
  // Approve and Deny of a quarantined device ask for devices:write, not for a platform admin.
  const ownGate = route === '/admin/quarantined' && entry.gate.requiredPermission?.resource === 'devices' && entry.gate.requiredPermission.action === 'write';
  if (route.startsWith('/admin/') && !ownGate && !entry.gate.platformAdminOnly && !parent?.gate.platformAdminOnly) {
    found.push(`${entry.href}: a platform admin page without that gate`);
  }
  const feature = /isFeatureVisibleForPage\('(\w+)'/.exec(page)?.[1];
  if (feature && entry.gate.feature !== feature && parent?.gate.feature !== feature) {
    found.push(`${entry.href}: the page is behind ${feature}, the entry is not`);
  }
  if (!owner && !hasGate(entry) && !hasGate(parent) && !OWN_ACCOUNT.test(route)) found.push(`${entry.href}: no gate and no page above it`);
  return found;
}

function text(key: string): string | undefined {
  const [ns, path] = key.includes(':') ? key.split(':') as [string, string] : ['common', key];
  const file = join(SRC, `locales/en/${ns}.json`);
  if (!existsSync(file)) return undefined;
  const value = path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], JSON.parse(readFileSync(file, 'utf8')));
  return typeof value === 'string' ? value : undefined;
}

describe('every address the palette can open', () => {
  it('has a page, a tab that the page reads, and the gate of its page', () => {
    expect(allPaletteEntries().length).toBeGreaterThan(150);
    expect(allPaletteEntries().flatMap(problems)).toEqual([]);
  });

  it.each<[string, PaletteEntry, string]>([
    ['an address without a page', { href: '/security/scores', parent: '/security', gate: {} }, 'no page'],
    ['a tab that the page does not read', { href: '/patches#approvals', parent: '/patches', gate: {} }, 'reads no tab'],
    ['a tab in a form that the page does not read', { href: '/operator#library', parent: '/operator', gate: {} }, 'reads no tab'],
    ['a page behind a feature flag', { href: '/devices/compare', parent: '/devices', gate: {} }, 'behind device_compare'],
    ['a page whose area has a gate', { href: '/reports/new', gate: {} }, 'has a gate'],
    ['a platform admin page', { href: '/admin/trust-queue', gate: {} }, 'platform admin'],
    ['the quarantined devices for everybody', { href: '/admin/quarantined', gate: { requiredPermission: { resource: 'devices', action: 'read' } } }, 'platform admin'],
    ['an old address', { href: '/alerts/rules', parent: '/alerts', gate: {} }, 'only redirects'],
  ])('is refused for %s', (_what, entry, problem) => {
    expect(problems(entry).join('\n')).toContain(problem);
  });

  // The first tab is the page itself. A page's new tab fails here until it is
  // offered, or is named with the reason why not.
  it('includes every tab of a page', () => {
    const LEFT_OUT = [
      '/patches#compliance', '/monitoring#assets', '/discovery#assets', '/cis-hardening#compliance', '/dns-security#overview',
      '/pam#overview', '/sensitive-data#dashboard', '/audit-baselines#dashboard', '/backup#overview', '/ai-risk#guardrails',
      '/operator#tab=tasks', '/settings/billing#defaults', '/agreements/signed#status=signed',
      // Nothing is left to do there; the notice about a declined agreement opens it.
      '/agreements/signed#status=closed',
      // The page itself lists it only once agents report into it.
      ...(patchOutcomesReleased() ? [] : ['/patches#missing-apps']),
      // Groups of the tabs that are offered.
      '/integrations#security', '/integrations#cloud-tenants', '/integrations#distributors',
    ];
    const offered = allPaletteEntries().map((entry) => entry.href);
    // Read as whole files, so more than their tabs is in the list.
    const { '/admin/system': _system, '/settings/partner': _partner, ...pages } = PAGE_TAB_KEYS;
    const tabs = Object.entries(pages).flatMap(([route, keys]) => keys.map((key) => `${route}${TAB_FORM[route] ?? '#'}${key}`));
    expect(tabs.filter((href) => !offered.includes(href) && !LEFT_OUT.includes(href))).toEqual([]);
    expect(LEFT_OUT.filter((href) => !tabs.includes(href))).toEqual([]);
  });

  it('stands in the list once', () => {
    const hrefs = [...PALETTE_VIEWS.map((view) => view.href), ...SETTINGS_CATALOG.map((entry) => entry.href)];
    expect(hrefs.filter((href, index) => hrefs.indexOf(href) !== index)).toEqual([]);
  });
});

describe('every tab of a record', () => {
  it.each(PALETTE_RECORDS.map((record) => [record.list, record] as const))('of %s is one that the page reads', (list, record) => {
    expect(listedAt(list)).toBeDefined();
    expect(record.tabs.filter((tab) => !RECORD_TAB_KEYS[list]!.includes(tab.hash)).map((tab) => tab.hash)).toEqual([]);
    expect(record.address.exec(record.href('0f0e0d0c-0b0a-4908-8706-050403020100'))?.[1]).toBeDefined();
  });
});

describe('every name', () => {
  const named = [...PALETTE_VIEWS, ...PALETTE_RECORDS, ...PALETTE_RECORDS.flatMap((record) => record.tabs)];

  it('is the text of its key', () => {
    expect(named.filter((entry) => text(entry.labelKey) !== entry.name).map((entry) => `${entry.labelKey}: "${entry.name}" / "${text(entry.labelKey)}"`)).toEqual([]);
  });

  it('beside it has a text too', () => {
    const keys = [...Object.values(PAGE_NAME_KEYS).flat(), ...PALETTE_VIEWS.flatMap((view) => [...(view.aliasKeys ?? []), ...(view.groupKey ? [view.groupKey] : [])])];
    expect(keys.filter((key) => !text(key))).toEqual([]);
  });

  it('or word belongs to an entry that exists', () => {
    expect(Object.keys(PAGE_NAME_KEYS).filter((href) => !listedAt(href))).toEqual([]);
    expect(Object.keys(SETTINGS_KEYWORDS).filter((id) => !SETTINGS_CATALOG.some((entry) => entry.id === id))).toEqual([]);
  });
});
