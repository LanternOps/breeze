import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { NavGateContext } from './navGates';
import { searchPalette, type PalettePlace } from './paletteIndex';
import { PALETTE_VIEWS } from './palettePages';

/**
 * What a person gets first for the words they type (#14905), with the English
 * texts of the pages themselves.
 */
const LOCALES = join(process.cwd(), 'src/locales');
const cache = new Map<string, unknown>();
function textIn(locale: string, key: string): string | undefined {
  const [ns, path] = key.includes(':') ? (key.split(':') as [string, string]) : ['common', key];
  const file = join(LOCALES, locale, `${ns}.json`);
  if (!cache.has(file)) cache.set(file, existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);
  const value = path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], cache.get(file));
  return typeof value === 'string' ? value : undefined;
}
const translateIn = (locale: string) => (key: string, fallback: string, values: Record<string, string> = {}) =>
  (textIn(locale, key) ?? textIn('en', key) ?? fallback).replace(/{{(\w+)}}/g, (_all, name: string) => values[name] ?? '');

const everything = [{ resource: '*', action: '*' }] as unknown as NavGateContext['permissions'];
const ctx = (over: Partial<NavGateContext> = {}): NavGateContext => ({
  isPlatformAdmin: true,
  permissions: everything,
  getScope: () => 'partner',
  toolSourcesEnabled: true,
  flowsEnabled: true,
  aiOperatorTasksEnabled: true,
  wispEnabled: true,
  aiForOfficeEnabled: true,
  serviceManagementMode: 'native',
  canManagePartnerWide: true,
  preAssignmentEnabled: true,
  vendorUpdatesEnabled: true,
  alertCorrelationEnabled: true,
  autopayEnabled: true,
  previewFeatures: ['device_compare', 'backup_client_encryption'],
  ...over,
});

const search = (query: string, over: Partial<NavGateContext> = {}, place: PalettePlace = {}, locale = 'en') =>
  searchPalette(query, ctx(over), translateIn(locale), place);
function first(query: string, over?: Partial<NavGateContext>, place?: PalettePlace, locale?: string) {
  const { pages, settings, settingsFirst } = search(query, over, place, locale);
  return (settingsFirst ? settings : pages)[0];
}
const all = (query: string, over?: Partial<NavGateContext>, place?: PalettePlace) => {
  const { pages, settings } = search(query, over, place);
  return [...pages, ...settings].map((hit) => hit.href);
};

const DEVICE = '0f0e0d0c-0b0a-4908-8706-050403020100';

describe('the first result for a word', () => {
  it.each([
    // Devices
    ['unassigned devices', '/devices/unassigned'],
    // The partner's rule, edited in one place.
    ['approval security', '/settings/partner#approval-security'],
    ['step-up', '/settings/partner#approval-security'],
    ['siem', '/settings/partner#event-logs'],
    ['log forwarding', '/settings/partner#event-logs'],
    ['unassigned', '/devices/unassigned'],
    ['deploy keys', '/devices/unassigned#deploy-keys'],
    ['device comparison', '/devices/compare'],
    ['compare', '/devices/compare'],
    ['smart group', '/devices/groups'],
    ['smart groups', '/devices/groups'],
    ['custom view', '/devices/groups'],
    // Tickets and alerts
    ['create ticket', '/tickets/new'],
    ['new ticket', '/tickets/new'],
    ['import tickets', '/tickets/import'],
    ['alert correlations', '/alerts/correlations'],
    ['correlations', '/alerts/correlations'],
    ['monitors', '/alerts/monitors'],
    ['delivery', '/alerts/delivery'],
    ['channels', '/alerts/delivery'],
    // Patches and software
    ['held versions', '/patches#held-versions'],
    ['vendor updates', '/patches#vendor-updates'],
    ['patch jobs', '/patches#jobs'],
    ['update rings', '/patches#rings'],
    ['patches', '/patches'],
    ['deployments', '/software#deployments'],
    // Policies and baselines
    ['breeze defaults', '/configuration-policies/defaults'],
    ['defaults', '/configuration-policies/defaults'],
    ['policy defaults', '/configuration-policies/defaults'],
    ['default policies', '/configuration-policies/defaults'],
    ['baseline approvals', '/audit-baselines#approvals'],
    ['approvals', '/approvals'],
    ['components', '/flows'],
    ['jobs', '/jobs'],
    // Security
    ['security score', '/security/score'],
    ['trends', '/security/trends'],
    ['recommendations', '/security/recommendations'],
    ['antivirus', '/security/antivirus'],
    ['firewall', '/security/firewall'],
    ['encryption', '/security/encryption'],
    ['password policy', '/security/password-policy'],
    ['admin audit', '/security/admin-audit'],
    ['threats', '/security/vulnerabilities'],
    ['security', '/security'],
    // Backup
    ['sql server', '/backup#mssql'],
    ['hyper-v', '/backup#hyperv'],
    ['vault', '/backup#vault'],
    ['sla', '/settings/ticketing#priorities'],
    ['backup sla', '/backup#sla'],
    ['verification', '/backup#verification'],
    ['bare metal', '/backup#recovery-bootstrap'],
    ['disaster recovery', '/dr'],
    ['backup', '/backup'],
    // Reports
    ['ad-hoc report', '/reports/adhoc'],
    ['report builder', '/reports/new'],
    ['report templates', '/reports/templates'],
    ['reports', '/reports'],
    ['partner overview', '/partner'],
    ['partner dashboard', '/partner'],
    // Settings
    ['webhooks', '/integrations#webhooks'],
    ['webhook', '/integrations#webhooks'],
    ['psa', '/integrations#psa'],
    ['integrations', '/integrations'],
    ['huntress', '/integrations#huntress'],
    ['microsoft 365', '/integrations#m365'],
    ['quickbooks', '/integrations#accounting'],
    ['statuses', '/settings/ticketing#statuses'],
    ['intake forms', '/settings/ticketing#forms'],
    ['rates', '/settings/billing#rates'],
    ['permissions', '/settings/roles'],
    ['saml', '/settings/sso'],
    ['installer', '/settings/enrollment-keys'],
    ['tickets', '/tickets'],
    ['devices', '/devices'],
    ['users', '/settings/users'],
  ])('%s opens %s', (query, href) => {
    expect(first(query)?.href).toBe(href);
  });

  it('is the page or tab with that name, for the name of every page in no menu', () => {
    // Another page has the same name; both are offered.
    const sameName = ['/account/connected-apps', '/audit-baselines#approvals'];
    for (const href of sameName) expect(all(PALETTE_VIEWS.find((view) => view.href === href)!.name)).toContain(href);
    const missed = PALETTE_VIEWS.filter((view) => !view.generic && !sameName.includes(view.href)).flatMap((view) => {
      const hit = first(translateIn('en')(view.labelKey, view.name));
      return hit?.href === view.href ? [] : [`${view.name}: ${hit?.href}, not ${view.href}`];
    });
    expect(missed).toEqual([]);
  });

  it('is the page with its translated name', () => {
    expect(first(textIn('de-DE', 'pages:titles.securityFirewall')!, {}, {}, 'de-DE')?.href).toBe('/security/firewall');
    expect(first('firewall status', {}, {}, 'de-DE')?.href).toBe('/security/firewall');
  });

  it('and the tab of the same name follows the page', () => {
    expect(all('approvals').slice(0, 2)).toEqual(['/approvals', '/audit-baselines#approvals']);
  });

  it('for "sla" is the one of tickets, with the one of backups among the pages and nothing about Slack', () => {
    const { pages, settings } = search('sla');
    expect(pages.map((hit) => hit.href)).toContain('/backup#sla');
    expect(settings.map((hit) => hit.href)).not.toContain('/settings/partner#notifications');
    expect(pages.map((hit) => hit.href)).not.toContain('/alerts/delivery');
    expect(all('slack')).toEqual(expect.arrayContaining(['/settings/partner#notifications', '/alerts/delivery']));
  });

  it('says which page a tab is in', () => {
    expect(first('held versions')).toMatchObject({ title: 'Held versions', description: 'Patches' });
    expect(first('webhooks')).toMatchObject({ title: 'Webhooks', description: 'Integrations' });
  });
});

describe('a tab of a record', () => {
  it('stands after the page that shows the same for all devices', () => {
    expect(first('event log')?.href).toBe('/logs');
    expect(all('event log')).toContain('/devices');
  });

  it.each([
    ['boot performance', '/devices', 'Open a device, then Boot performance'],
    ['wake on lan', '/configuration-policies', 'Open a policy, then Wake on LAN'],
    ['wol', '/configuration-policies', 'Open a policy, then Wake on LAN'],
    ['apply baseline', '/audit-baselines', 'Open a baseline, then Apply'],
    ['customer portal', undefined, undefined],
  ])('%s leads to the list a person chooses the record from', (query, href, description) => {
    const hit = first(query);
    if (href) expect(hit).toMatchObject({ href, description });
    else expect(hit?.href).not.toBe('/organizations');
  });

  it('does not offer the event logs of the partner for "retention", which that tab does not set', () => {
    expect(all('retention')).not.toContain('/settings/partner#event-logs');
  });

  it.each([
    ['event log', `/devices/${DEVICE}`, `/devices/${DEVICE}#eventlog`],
    ['boot performance', `/devices/${DEVICE}`, `/devices/${DEVICE}#boot-performance`],
    ['wake on lan', `/configuration-policies/${DEVICE}`, `/configuration-policies/${DEVICE}#wake_on_lan`],
    ['apply', `/audit-baselines/${DEVICE}`, `/audit-baselines/${DEVICE}#apply`],
    ['audit retention', `/settings/organizations/${DEVICE}`, `/settings/organizations/${DEVICE}#audit-retention`],
  ])('%s on the open record opens the tab', (query, pathname, href) => {
    expect(first(query, {}, { pathname })?.href).toBe(href);
  });

  it('opens the settings of the organization in the header from any page', () => {
    expect(first('audit retention', {}, { pathname: '/devices', organizationId: DEVICE })?.href)
      .toBe(`/settings/organizations/${DEVICE}#audit-retention`);
  });

  it.each(['branding', 'notifications', 'customer portal', 'event logs'])('of that organization comes after the own settings of the partner, for %s', (query) => {
    const place = { pathname: '/devices', organizationId: DEVICE };
    expect(first(query, {}, place)?.href).not.toContain('/settings/organizations/');
    expect(first(query, {}, place, 'de-DE')?.href).not.toContain('/settings/organizations/');
    expect(all(query, {}, place).some((href) => href.startsWith(`/settings/organizations/${DEVICE}#`))).toBe(true);
  });

  it('comes first while the settings of that organization are open', () => {
    expect(first('branding', {}, { pathname: `/settings/organizations/${DEVICE}` })?.href).toBe(`/settings/organizations/${DEVICE}#branding`);
  });

  it('names the organization', () => {
    const place = { pathname: '/devices', organizationId: DEVICE, organizationName: (id: string) => (id === DEVICE ? 'Acme' : undefined) };
    expect(first('audit retention', {}, place)?.description).toBe('Organization Settings · Acme');
  });

  it('does not offer the domains of an organization: whether they open depends on a role that only the server knows', () => {
    expect(all('domains', {}, { pathname: `/settings/organizations/${DEVICE}` })).not.toContain(`/settings/organizations/${DEVICE}#domains`);
  });

  it('comes after a page with the word', () => {
    expect(first('patches', {}, { pathname: `/devices/${DEVICE}` })?.href).toBe('/patches');
    expect(all('patches', {}, { pathname: `/devices/${DEVICE}` })).toContain(`/devices/${DEVICE}#patches`);
  });
});

describe('a page the person may not open is not offered', () => {
  const only = (...held: string[]) => ({
    isPlatformAdmin: false,
    permissions: held.map((one) => ({ resource: one.split(':')[0]!, action: one.split(':')[1]! })) as unknown as NavGateContext['permissions'],
  });
  it.each<[string, string, Partial<NavGateContext>]>([
    ['unassigned devices', '/devices/unassigned', { preAssignmentEnabled: false }],
    ['unassigned devices', '/devices/unassigned', { canManagePartnerWide: false }],
    ['device comparison', '/devices/compare', { previewFeatures: [] }],
    ['alert correlations', '/alerts/correlations', { alertCorrelationEnabled: false }],
    ['alert correlations', '/alerts/correlations', { alertCorrelationEnabled: undefined }],
    ['vendor updates', '/patches#vendor-updates', { vendorUpdatesEnabled: undefined }],
    ['create ticket', '/tickets/new', only('tickets:read')],
    ['create ticket', '/tickets/new', { serviceManagementMode: 'external' }],
    ['import tickets', '/tickets/import', { canManagePartnerWide: false }],
    ['report builder', '/reports/new', only('reports:read')],
    ['firewall status', '/security/firewall', only('alerts:read')],
    ['webhooks', '/integrations#webhooks', only('organizations:read')],
    ['trust queue', '/admin/trust-queue', { isPlatformAdmin: false }],
    ['new automation', '/flows/new', { flowsEnabled: false }],
    ['encryption', '/backup#encryption', { previewFeatures: [] }],
    ['event log', '/devices', only('alerts:read')],
    // The tab's own read asks for more than the page.
    ['denials', '/ai-risk#denials', only('devices:read')],
    ['analytics', '/ai-risk#analytics', only('devices:read')],
    ['tool discovery', '/ai-risk#discovery', only('devices:read')],
    ['rate limits', '/ai-risk#rate-limits', only('devices:read')],
    ['script proposals', '/ai-risk#proposals', only('devices:read')],
    ['huntress', '/integrations#huntress', { canManagePartnerWide: false }],
    ['unifi', '/integrations#unifi', { canManagePartnerWide: false }],
    ['pax8', '/integrations#pax8', { canManagePartnerWide: false }],
    ['accounting', '/integrations#accounting', { canManagePartnerWide: false }],
    ['stripe', '/integrations#stripe', { canManagePartnerWide: false }],
    ['edr providers', '/integrations#edr', { getScope: () => 'organization' }],
    ['intake forms', '/settings/ticketing#forms', only('billing:manage')],
    ['routing', '/settings/ticketing#routing', only('billing:manage')],
    ['time capture', '/settings/ticketing#timeTracking', only('billing:manage')],
    ['partner overview', '/partner', only('organizations:read')],
    ['topology', '/discovery#topology', only('devices:read')],
    ['baseline list', '/audit-baselines#baselines', only('devices:read', 'organizations:read')],
    ['approvals', '/audit-baselines#approvals', only('devices:read', 'organizations:read')],
    ['sql server', '/backup#mssql', only('backup:read', 'devices:read')],
    ['backup encryption', '/backup#encryption', only('backup:read', 'devices:read')],
    ['statuses', '/settings/ticketing#statuses', only('organizations:read')],
    ['update rings', '/patches#rings', { getScope: () => 'organization' }],
    ['ad-hoc report', '/reports/adhoc', only('reports:read', 'reports:write')],
    ['import tickets', '/tickets/import', only('tickets:read')],
    ['import tickets', '/tickets/import', only('tickets:read', 'organizations:read')],
    ['quick support', '/remote/quick-support', only('devices:read')],
    ['quick support', '/remote/quick-support', { getScope: () => 'organization' }],
  ])('%s: not %s', (query, href, over) => {
    expect(all(query)).toContain(href);
    expect(all(query, over)).not.toContain(href);
  });

  // Each case above hides one entry; its page stays, so the entry's own gate is what hides it.
  it.each<[string, string, Partial<NavGateContext>]>([
    ['discovery', '/discovery', only('devices:read')],
    ['compliance baselines', '/audit-baselines', only('devices:read', 'organizations:read')],
    ['backup', '/backup', only('backup:read', 'devices:read')],
    ['ticketing', '/settings/ticketing', only('organizations:read')],
    ['patches', '/patches', { getScope: () => 'organization' }],
    ['reports', '/reports', only('reports:read', 'reports:write')],
    // Its restore asks for backup:read only.
    ['hyper-v', '/backup#hyperv', only('backup:read')],
    ['import tickets', '/tickets/import', only('tickets:read', 'organizations:read', 'organizations:write')],
    ['quick support', '/remote/quick-support', only('remote:access')],
    ['remote access', '/remote', { ...only('remote:access'), getScope: () => 'organization' }],
  ])('%s: still %s', (query, href, over) => {
    expect(all(query, over)).toContain(href);
  });

  it.each([
    ['topology', `/devices/${DEVICE}`, 'topology:read', ['devices:read']],
    ['apply', `/audit-baselines/${DEVICE}`, 'audit:read', ['devices:read', 'organizations:read']],
    // Without it the page shows its overview in place of the tab.
    ['ai tasks', `/devices/${DEVICE}`, 'ai_agents:read', ['devices:read']],
    ['scripts', `/devices/${DEVICE}`, 'scripts:read', ['devices:read']],
  ])('%s of an open record asks for the permission of its read', (query, pathname, needed, held) => {
    const tabs = (...permissions: string[]) => all(query, only(...permissions), { pathname }).filter((href) => href.startsWith(`${pathname}#`));
    expect(tabs(...held, needed)).toHaveLength(1);
    expect(tabs(...held)).toEqual([]);
  });

  it('and one the person may open is: a technician who may triage finds the holding area', () => {
    expect(first('unassigned devices', { canManagePartnerWide: false, holdingAreaTriage: true })?.href).toBe('/devices/unassigned');
  });
});

vi.setConfig({ testTimeout: 20_000 });
