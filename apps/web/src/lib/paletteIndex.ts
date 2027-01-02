import { navSections, footerNav, topLevelNav } from '../components/layout/Sidebar';
import { ALL_TABS } from '../components/settings/partnerSettings/tabRegistry';
import { SETTINGS_CATALOG } from './settingsCatalog';
import { isNavGateVisible, navItemHref, type NavGate, type NavGateContext } from './navGates';
import { searchSettingsCatalog, type SettingsTranslate } from './settingsSearch';
import { isFeatureHiddenForViewer } from './featureMaturity';
import { AFTER_EQUALS, byRank, matchRank, RANK } from './paletteRank';
import { ORG_SETTINGS_RECORD, PAGE_NAME_KEYS, PALETTE_RECORDS, PALETTE_VIEWS, type PaletteRecord } from './palettePages';

/**
 * Cmd+K "Pages" and "Settings" results (#12210, #12216, #14905). The pages of
 * the menu come from the sidebar's own `topLevelNav` / `navSections`, settings
 * screens from the catalogue and the Partner Settings tab registry; pages and
 * tabs in no menu are listed in `palettePages.ts`. All are filtered by
 * `isNavGateVisible`, so the palette never offers a page the user cannot open.
 */
export interface PaletteIndexHit {
  id: string;
  title: string;
  description: string;
  href: string;
  /** How well it matches, smallest first (see `RANK`). */
  rank: number;
}

/**
 * Extra search terms per nav href (English; the localized title is matched
 * separately). Only synonyms people actually type, not restatements of the
 * label. Keyed by href so the list can't drift from a renamed label.
 */
export const NAV_KEYWORDS: Record<string, readonly string[]> = {
  '/': ['home', 'overview'],
  '/organizations': ['customers', 'clients', 'tenants', 'companies'],
  '/devices': ['computers', 'endpoints', 'machines', 'servers', 'assets', 'inventory', 'agents'],
  '/alerts': ['notifications', 'warnings', 'incidents', 'alarms'],
  '/approvals': ['pending', 'authorize', 'elevation', 'approvals'],
  '/incidents': ['threats', 'breach', 'security events', 'incident response', 'security incidents'],
  '/remote': ['rdp', 'remote desktop', 'terminal', 'ssh', 'screen sharing', 'connect'],
  '/scripts': ['powershell', 'bash', 'commands', 'run script'],
  '/jobs': ['automation', 'automations', 'job', 'jobs', 'scheduled tasks', 'schedule', 'cron', 'tasks'],
  '/flows': ['automation', 'workflow', 'workflows', 'components', 'flow components'],
  '/patches': ['updates', 'windows update', 'patching', 'hotfix', 'patch compliance', 'missing patches'],
  '/vulnerabilities': ['cve', 'cves', 'exposure', 'security holes'],
  '/wisp': ['assistant', 'ai assistant'],
  '/ai/chat': ['assistant', 'chatbot', 'llm', 'ai assistant'],
  '/ai-agents/runs': ['agent runs', 'run history'],
  '/operator': ['operator', 'delegated tasks'],
  '/ai-agents/impact': ['time saved', 'ai value'],
  // Saved filters and saved views became device groups (#13184).
  '/devices/groups': ['group', 'collections', 'tags', 'saved filters', 'saved views', 'saved searches', 'smart group', 'smart groups', 'dynamic group', 'custom view', 'custom views'],
  '/sites': ['locations', 'offices', 'branches'],
  '/devices/unassigned': ['unassigned', 'pre-assignment', 'unclaimed', 'pending devices', 'holding area'],
  '/admin/quarantined': ['quarantine', 'approve device', 'blocked device'],
  '/configuration-policies': ['policy', 'policies', 'baseline', 'gpo', 'profiles'],
  '/software': ['apps', 'applications', 'deploy', 'install', 'packages'],
  '/software-inventory': ['installed software', 'applications', 'apps'],
  '/software-policies': ['allowlist', 'blocklist', 'blacklist', 'whitelist'],
  '/monitoring': ['snmp', 'ping', 'uptime', 'network monitoring', 'switches', 'routers'],
  '/monitoring/printers': ['printers', 'toner', 'ink', 'supplies', 'page counts'],
  '/discovery': ['discovery', 'scan', 'network scan', 'find devices'],
  '/onedrive': ['sharepoint', 'cloud files'],
  '/endpoint-messages': ['popup', 'notify users', 'message users', 'broadcast'],
  '/security': ['security dashboard', 'protection', 'posture'],
  '/security/scans': ['scans', 'ioc', 'yara', 'malware', 'threat hunt'],
  '/security/detection-rules': ['yara', 'rules', 'ioc'],
  '/security/edr': ['endpoint detection', 'sentinelone', 'huntress', 'defender'],
  '/dns-security': ['dns filtering', 'web filter', 'content filter', 'blocklist'],
  '/pam': ['privileged', 'privileged access', 'elevation', 'admin rights', 'local admin', 'uac'],
  '/security/user-risk': ['risky users', 'identity'],
  '/sensitive-data': ['pii', 'dlp', 'data loss', 'credit card'],
  '/peripherals': ['usb', 'removable', 'devices control', 'external drives'],
  '/ai-risk': ['guardrails', 'shadow ai', 'chatgpt', 'llm usage', 'ai risk', 'governance'],
  '/cis-hardening': ['benchmark', 'hardening', 'cis'],
  '/audit-baselines': ['compliance', 'baseline', 'baselines', 'drift'],
  '/backup': ['backup', 'backups', 'recovery'],
  '/c2c': ['microsoft 365 backup', 'm365 backup', 'google workspace backup', 'cloud to cloud', 'saas backup'],
  '/dr': ['dr', 'failover', 'business continuity', 'notfallwiederherstellung'],
  '/tickets': ['helpdesk', 'help desk', 'service desk', 'support', 'issues', 'cases', 'psa', 'sla'],
  '/timesheet': ['time tracking', 'hours', 'time entries', 'billable'],
  '/billing/quotes': ['proposals', 'estimates'],
  '/billing/autopay': ['automatic payment', 'automatic payments', 'direct debit', 'ach', 'card on file'],
  '/billing/invoices': ['billing', 'payments', 'bills', 'invoicing'],
  '/contracts': ['agreements', 'recurring', 'mrr'],
  '/agreements/templates': ['contracts', 'terms', 'signed', 'documents'],
  '/reports': ['export', 'scheduled reports', 'pdf', 'executive summary'],
  '/analytics': ['dashboards', 'charts', 'metrics', 'stats'],
  '/devices/posture': ['health', 'fleet health', 'score'],
  '/devices/time': ['ntp', 'clock', 'time drift'],
  '/audit': ['audit', 'audit log', 'activity', 'history', 'who did what', 'changes'],
  '/logs': ['event logs', 'logs', 'syslog', 'windows events', 'event viewer'],
};

/** English-only extra terms for Partner Settings sections, keyed by URL hash. */
export const PARTNER_SETTINGS_KEYWORDS: Record<string, readonly string[]> = {
  company: ['business', 'name', 'address', 'logo'],
  regional: ['timezone', 'language', 'locale', 'currency', 'date format'],
  modules: ['features', 'enable', 'service desk', 'products'],
  defaults: ['default settings', 'agent defaults'],
  'event-logs': ['logs', 'log forwarding', 'siem'],
  'remote-access': ['rdp', 'remote desktop', 'consent'],
  'known-guests': ['wifi', 'guest network'],
  security: ['mfa', '2fa', 'password policy', 'session timeout', 'ip allowlist'],
  'caller-verification': ['phone', 'callers', 'voice'],
  notifications: ['alerts', 'email notifications', 'sms', 'slack', 'teams', 'webhooks', 'channels'],
  'email-templates': ['email templates', 'templates', 'email', 'invoice email', 'quote email', 'invite email'],
  'sending-domains': ['sender', 'dkim', 'spf', 'from address', 'smtp'],
  'ai-provider': ['openai', 'anthropic', 'models', 'api key', 'llm'],
  'ai-features': ['copilot', 'wisp', 'assistant'],
  'ai-budgets': ['spend', 'limits', 'cost', 'credits', 'tokens'],
  'ai-approvals': ['approval', 'human in the loop', 'tool approvals'],
  branding: ['logo', 'colors', 'theme', 'white label', 'whitelabel', 'customize'],
  'login-branding': ['login page', 'sign in page', 'logo', 'white label'],
  'trust-center': ['trust page', 'security page', 'compliance page', 'soc 2'],
  'customer-portal': ['portal', 'registration', 'sign up', 'end users', 'self service'],
};

/**
 * Words that name the Jobs tab itself. With Flows on the Automations entry
 * opens `/flows`, but these must land on `/jobs` (#12498).
 */
const JOBS_TAB_KEYWORDS = ['job', 'jobs'] as const;

type NavItem = (typeof topLevelNav)[number];
interface NavEntry { item: NavItem; section?: (typeof navSections)[number] }

const NAV_ENTRIES: readonly NavEntry[] = [
  ...[...topLevelNav, ...footerNav].map((item) => ({ item })),
  ...navSections.flatMap((section) => section.items.map((item) => ({ item, section }))),
];

/** `isNavGateVisible`, and the two gates that the sidebar draws in its own way. */
function mayOpen(gate: NavGate & Pick<NavItem, 'requiresAiOperatorTasks' | 'lockedWhenWispOff'>, ctx: NavGateContext): boolean {
  if (gate.requiresAiOperatorTasks && ctx.aiOperatorTasksEnabled !== true) return false;
  if (gate.lockedWhenWispOff && ctx.wispEnabled !== true) return false;
  return isNavGateVisible(gate, ctx);
}

const showsEntry = ({ item, section }: NavEntry, ctx: NavGateContext): boolean =>
  (!section || isNavGateVisible(section, ctx)) && mayOpen(item, ctx);

const pageNames = (href: string, translate: SettingsTranslate): string[] =>
  (PAGE_NAME_KEYS[href] ?? []).map((key) => translate(key, '')).filter(Boolean);

interface ParentEntry { title: string; inSettings: boolean }

/** The entry a view belongs to, or null when this user does not see it. */
function visibleParent(href: string, ctx: NavGateContext, translate: SettingsTranslate): ParentEntry | null {
  const nav = NAV_ENTRIES.find((entry) => entry.item.href === href);
  if (nav) {
    return showsEntry(nav, ctx) ? { title: translate(nav.item.labelKey ?? '', nav.item.name), inSettings: false } : null;
  }
  const entry = SETTINGS_CATALOG.find((e) => e.href === href);
  return entry && isNavGateVisible(entry, ctx) ? { title: translate(entry.labelKey, entry.name), inSettings: true } : null;
}

/** The pages of the menu. */
function searchMenu(query: string, ctx: NavGateContext, translate: SettingsTranslate): PaletteIndexHit[] {
  const needle = query.trim().toLowerCase();
  const hits: PaletteIndexHit[] = [];
  const seen = new Set<string>();
  for (const entry of NAV_ENTRIES) {
    const { item, section } = entry;
    if (seen.has(item.href) || !showsEntry(entry, ctx)) continue;
    const title = translate(item.labelKey ?? '', item.name);
    const sectionLabel = section && translate(section.labelKey ?? '', section.label);
    const href = navItemHref(item, ctx.flowsEnabled);
    // The one Automations entry answers to both the Jobs and the Flows
    // synonyms (Flows' only while Flows is on).
    const keywords = [
      ...(NAV_KEYWORDS[item.href] ?? []),
      ...(href === item.hrefWhenFlows ? NAV_KEYWORDS[href] ?? [] : []),
    ];
    // A section name ("Security", "Backup") lists the section's pages.
    const rank = matchRank(needle, { names: [title, item.name, ...pageNames(href, translate)], keywords, weak: [sectionLabel] });
    const jobsTab = item.href === '/jobs' && href !== item.href && (JOBS_TAB_KEYWORDS as readonly string[]).includes(needle);
    if (!jobsTab && rank === null) continue;
    const target = jobsTab ? item.href : href;
    seen.add(item.href);
    hits.push({ id: target, title, description: sectionLabel ?? '', href: target, rank: jobsTab ? RANK.name : rank! });
  }
  return hits;
}

/** The pages and tabs in no menu (`PALETTE_VIEWS`), each under Pages or Settings as its parent entry is. */
function searchViews(query: string, ctx: NavGateContext, translate: SettingsTranslate): { pages: PaletteIndexHit[]; settings: PaletteIndexHit[] } {
  const found = { pages: [] as PaletteIndexHit[], settings: [] as PaletteIndexHit[] };
  for (const view of PALETTE_VIEWS) {
    const title = translate(view.labelKey, view.name);
    const rank = matchRank(query, {
      names: [title, view.name, ...(view.aliasKeys ?? []).map((key) => translate(key, ''))],
      keywords: view.keywords,
      // A view without `#` or `?` is a page of its own.
      tab: /[#?]/.test(view.href),
      generic: view.generic,
    });
    if (rank === null || !mayOpen(view, ctx)) continue;
    const parent = view.parent === undefined ? undefined : visibleParent(view.parent, ctx, translate);
    if (parent === null) continue;
    const description = parent?.title ?? (view.groupKey ? translate(view.groupKey, '') : '');
    (parent?.inSettings ? found.settings : found.pages).push({ id: view.href, title, description, href: view.href, rank });
  }
  return found;
}

/** Where the person is, for the tabs of the record they have open. */
export interface PalettePlace {
  pathname?: string;
  /** The header's organization: its settings can be opened from anywhere. */
  organizationId?: string | null;
  organizationName?: (id: string) => string | undefined;
}

/**
 * Tabs of a record. With the record open, the tab itself; without one, the list
 * a person chooses the record from, after every page that has the name itself.
 */
function searchRecordTabs(query: string, ctx: NavGateContext, translate: SettingsTranslate, place: PalettePlace): PaletteIndexHit[] {
  const hits: PaletteIndexHit[] = [];
  for (const record of PALETTE_RECORDS) {
    const list = visibleParent(record.list, ctx, translate);
    if (!list) continue;
    const openId = record.address.exec(place.pathname ?? '')?.[1];
    const ofOrganization = record === ORG_SETTINGS_RECORD;
    const id = openId ?? (ofOrganization ? place.organizationId ?? undefined : undefined);
    const found = record.tabs.flatMap((tab) => {
      if (!mayOpen(tab, ctx) || (tab.onRecordOnly && !id)) return [];
      const title = translate(tab.labelKey, tab.name);
      const rank = matchRank(query, { names: [title, tab.name], keywords: tab.keywords, tab: true });
      return rank === null ? [] : [{ tab, title, rank }];
    }).sort(byRank);
    if (id) {
      const owner = ofOrganization ? place.organizationName?.(id) : undefined;
      const description = [translate(record.labelKey, record.name), owner].filter(Boolean).join(' · ');
      hits.push(...found.map(({ tab, title, rank }) => {
        const href = `${record.href(id)}#${tab.hash}`;
        // The header's organization is not what the person looks at: the
        // partner's own setting of the same name goes first.
        return { id: href, title, description, href, rank: openId ? rank : rank + AFTER_EQUALS };
      }));
    } else if (found[0] && found[0].rank <= RANK.nameStart && query.trim().length > 2) {
      hits.push({ id: `${record.list}:${found[0].tab.hash}`, title: list.title, description: translate(record.openThenKey, record.openThen, { tab: found[0].title }), href: record.list, rank: RANK.recordList });
    }
  }
  return hits;
}

/** The better match of each address, best first; equal ones keep their order. */
function bestFirst(hits: readonly PaletteIndexHit[]): PaletteIndexHit[] {
  const taken = new Set<string>();
  return [...hits].sort(byRank).filter(({ href }) => !taken.has(href) && taken.add(href));
}

/** Pages for the palette: the menu's, those in no menu, tabs, and the tabs of a record. */
export function searchNavPages(
  query: string,
  ctx: NavGateContext,
  translate: SettingsTranslate,
  place: PalettePlace = {},
): PaletteIndexHit[] {
  if (!query.trim()) return [];
  return bestFirst([
    ...searchMenu(query, ctx, translate),
    ...searchViews(query, ctx, translate).pages,
    ...searchRecordTabs(query, ctx, translate, place),
  ]);
}

/**
 * Both local sections of the palette. An address stands in one of them only: a
 * settings screen that the menu has too is under Settings. `settingsFirst`:
 * the best settings result matches better than the best page.
 */
export function searchPalette(
  query: string,
  ctx: NavGateContext,
  translate: SettingsTranslate,
  place: PalettePlace = {},
): { pages: PaletteIndexHit[]; settings: PaletteIndexHit[]; settingsFirst: boolean } {
  if (!query.trim()) return { pages: [], settings: [], settingsFirst: false };
  const nav = searchNavPages(query, ctx, translate, place);
  const catalog = searchSettingsCatalog(query, ctx, translate).map((hit): PaletteIndexHit => ({
    ...hit,
    rank: Math.min(hit.rank, nav.find((page) => page.href === hit.href)?.rank ?? hit.rank),
  }));
  const catalogHrefs = new Set(catalog.map((hit) => hit.href));
  const pages = nav.filter((hit) => !catalogHrefs.has(hit.href));
  const pageHrefs = new Set(pages.map((hit) => hit.href));
  const settings = bestFirst([
    ...catalog,
    ...searchPartnerSettingsTabs(query, ctx, translate),
    ...searchViews(query, ctx, translate).settings,
  ]).filter((hit) => !pageHrefs.has(hit.href));
  return {
    pages,
    settings,
    settingsFirst: settings.length > 0 && (pages.length === 0 || settings[0]!.rank < pages[0]!.rank),
  };
}

/**
 * Whether the sidebar shows this user the nav entry for `href`: the entry's own
 * gate and its section's. Lets the palette hide a kind of record together with
 * its page (tickets, #12752) without a second copy of the gate.
 */
export function isNavEntryVisible(href: string, ctx: NavGateContext): boolean {
  return NAV_ENTRIES.some((entry) => entry.item.href === href && showsEntry(entry, ctx));
}

const PARTNER_ENTRY = SETTINGS_CATALOG.find((e) => e.id === 'partner')!;
// Capability-gated sections (their rail visibility is fetched by the page) are
// not offered: the palette cannot know whether they are available.
const CAPABILITY_GATED = new Set(['sendingDomains', 'callerVerification']);

/** Partner Settings sections as `/settings/partner#<hash>` results (#12216). */
export function searchPartnerSettingsTabs(
  query: string,
  ctx: NavGateContext,
  translate: SettingsTranslate,
): PaletteIndexHit[] {
  if (!query.trim() || !isNavGateVisible(PARTNER_ENTRY, ctx)) return [];

  const hits: PaletteIndexHit[] = [];
  for (const tab of ALL_TABS) {
    if (CAPABILITY_GATED.has(tab.key)) continue;
    if (tab.feature && isFeatureHiddenForViewer(tab.feature, ctx.previewFeatures)) continue;
    const title = translate(`settings:${tab.label}`, tab.key);
    const description = translate(`settings:${tab.description}`, '');
    const href = tab.kind === 'link' && tab.href ? tab.href : `/settings/partner#${tab.hash}`;
    const rank = matchRank(query, { names: [title, tab.hash.replace(/-/g, ' ')], keywords: PARTNER_SETTINGS_KEYWORDS[tab.hash], weak: [description], tab: true });
    if (rank !== null) hits.push({ id: `partner-${tab.hash}`, title, description, href, rank });
  }
  return hits;
}

export interface PaletteEntry { href: string; gate: NavGate; parent?: string }

/** Every address the palette can open by itself, for the test that holds each against its page. */
export function allPaletteEntries(): PaletteEntry[] {
  return [
    ...NAV_ENTRIES.flatMap(({ item }) => [item.href, item.hrefWhenFlows].flatMap((href) => (href ? [{ href, gate: item }] : []))),
    ...SETTINGS_CATALOG.filter((entry) => !entry.sidebarOnly).map((entry) => ({ href: entry.href, gate: entry })),
    ...ALL_TABS.map((tab) => ({
      href: tab.kind === 'link' && tab.href ? tab.href : `/settings/partner#${tab.hash}`, gate: { feature: tab.feature }, parent: PARTNER_ENTRY.href,
    })),
    ...PALETTE_VIEWS.map((view) => ({ href: view.href, gate: view, parent: view.parent })),
  ];
}
