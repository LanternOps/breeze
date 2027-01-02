import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Building2,
  Clock,
  FileCode,
  Keyboard,
  LayoutDashboard,
  Loader2,
  MapPin,
  MessageSquare,
  Monitor,
  Plus,
  Search,
  Settings,
  Sparkles,
  Terminal,
  Ticket,
  Workflow,
  Zap,
  type LucideIcon
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Dialog } from '../shared/Dialog';
import { requestDockFocus } from './dockFocus';
import { useTranslation } from 'react-i18next';
import { useKnownAutopayEnabled } from '../../lib/autopayVisibility';
import { navigateTo } from '@/lib/navigation';
import { seedRouterHistoryState } from '@/lib/replaceUrl';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useAiStore } from '../../stores/aiStore';
import { useJwtClaims } from '../../lib/authScope';
import { getPartnersMe } from '../../lib/api/partnersMe';
import { useFullPartnerAccess } from '../../lib/fullPartnerAccess';
import { hasPermission, usePermissions } from '../../lib/permissions';
import { dialogInHash, setDevicesDialogHash } from '../devices/devicesDialogHash';
import { currentSiteAddress } from '../../lib/siteAddress';
import { isNavEntryVisible, searchPalette, type PaletteIndexHit } from '../../lib/paletteIndex';
import { identifierLookup } from '../../lib/paletteIdentifiers';
import { listWithSearch, openInAllOrganizations, pickMore } from '../../lib/paletteMore';
import { modifierKey } from '../../lib/keyboard/shortcutKeys';
import { useHoldingAreaTriage } from '../../lib/holdingAreaAccess';
import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
import { useUiStore } from '../../stores/uiStore';
import { useRecentsStore, type RecentPage } from '../../stores/recentsStore';
import { PALETTE_VIEWS } from '../../lib/palettePages';
import { SETTINGS_CATALOG } from '../../lib/settingsCatalog';
import { footerNav, navSections, topLevelNav } from './Sidebar';
import { visibleTabs as visibleOrgRecordTabs } from '../organizations/record/orgRecordTabs';
import { ticketStatusSchema, type FeatureKey, type PermissionAction, type PermissionResource } from '@breeze/shared';
import type { NavGateContext } from '../../lib/navGates';
import { isFeatureHiddenForViewer, isHrefHidden, usePreviewFeatures } from '../../lib/featureMaturity';

type SearchCategory = 'devices' | 'organizations' | 'sites' | 'scripts' | 'flows' | 'alerts' | 'tickets' | 'pages' | 'settings';

/** What a device was found by when it was not its name; the keys of `layout.search.match`. */
const MATCH_FIELDS = ['serialNumber', 'macAddress', 'ipAddress'] as const;
type DeviceMatch = { field: (typeof MATCH_FIELDS)[number]; value: string };

type SearchResult = {
  id?: string;
  type: SearchCategory;
  title: string;
  description?: string;
  href?: string;
  /** The result's customer (#11803). null = partner-wide (no single customer). */
  orgId?: string | null;
  orgName?: string | null;
  match?: DeviceMatch;
};

type CommandItem = {
  key: string;
  title: string;
  description?: string;
  href?: string;
  /** Runs instead of navigating (e.g. open the shortcuts sheet). */
  onSelect?: () => void;
  icon: LucideIcon;
  kind: 'action' | 'recent' | 'result';
  category?: SearchCategory;
  /** Customer, the second line of a server result (#11803). */
  orgLabel?: string;
  /** A tab of the result above it (a site's Devices tab), drawn indented. */
  subResult?: boolean;
};

type Section = {
  id: string;
  label: string;
  /** common.json key for the heading; defaults to `layout.search.sections.<id>`. */
  labelKey?: string;
  icon: LucideIcon;
  items: CommandItem[];
  /** There are more of this kind than its items, and no list that could be opened with the search. */
  cut?: boolean;
};

const CATEGORY_ORDER: SearchCategory[] = [
  'devices',
  'organizations',
  'sites',
  'scripts',
  'flows',
  'alerts',
  'tickets',
  'pages',
  'settings'
];

const CATEGORY_CONFIG: Record<
  SearchCategory,
  {
    label: string;
    icon: LucideIcon;
    baseHref: string;
    detailHref?: (id: string) => string;
  }
> = {
  devices: {
    label: 'Devices',
    icon: Monitor,
    baseHref: '/devices',
    detailHref: (id) => `/devices/${id}`
  },
  organizations: {
    label: 'Organizations',
    icon: Building2,
    baseHref: '/organizations',
    detailHref: (id) => `/organizations/${id}`
  },
  sites: {
    label: 'Sites',
    icon: MapPin,
    baseHref: '/sites',
    detailHref: (id) => `/sites/${id}`
  },
  scripts: {
    label: 'Scripts',
    icon: FileCode,
    baseHref: '/scripts',
    detailHref: (id) => `/scripts/${id}`
  },
  flows: {
    label: 'Flows',
    icon: Workflow,
    baseHref: '/flows',
    detailHref: (id) => `/flows/${id}`
  },
  alerts: {
    label: 'Alerts',
    icon: Bell,
    baseHref: '/alerts',
    detailHref: (id) => `/alerts/${id}`
  },
  tickets: {
    label: 'Tickets',
    icon: Ticket,
    baseHref: '/tickets',
    detailHref: (id) => `/tickets/${id}`
  },
  pages: {
    label: 'Pages',
    icon: LayoutDashboard,
    baseHref: '/'
  },
  settings: {
    label: 'Settings',
    icon: Settings,
    baseHref: '/settings'
  }
};

// The site record's tabs, offered under each site result (#14526): the
// record's own tab hash and the common.json key of its label. Devices reuses
// the palette's own Devices heading; the other two have no existing key.
const SITE_RECORD_TABS = [
  { hash: 'devices', labelKey: 'layout.search.sections.devices' },
  { hash: 'policies', labelKey: 'layout.search.siteTabs.policies' },
  { hash: 'details', labelKey: 'layout.search.siteTabs.details' },
] as const;

// Section headings that reuse an existing common.json key instead of
// `layout.search.sections.<id>`: the Sites, Organizations, Flows and Tickets headings
// are the nav's own names.
const SECTION_LABEL_KEYS: Partial<Record<SearchCategory, string>> = {
  organizations: 'nav.organizations',
  sites: 'nav.sites',
  flows: 'nav.flows',
  tickets: 'nav.tickets',
};

// Labels live under common.json `layout.search.actions.<id>` / `<id>Description`.
export type QuickAction = {
  key: string;
  id: 'newDevice' | 'runScript' | 'alertRules' | 'keyboardShortcuts';
  href?: string;
  icon: LucideIcon;
  /** Feature maturity registry key: a hidden key drops the action unless previewed. */
  feature?: FeatureKey;
  /** Without this grant the page opens no such dialog, or cannot be read. */
  permission?: { resource: PermissionResource; action: PermissionAction };
};

export const QUICK_ACTIONS: readonly QuickAction[] = [
  { key: 'action:new-device', id: 'newDevice', href: '/devices#add-device', icon: Plus, permission: { resource: 'organizations', action: 'write' } },
  { key: 'action:run-script', id: 'runScript', href: '/scripts', icon: Terminal, permission: { resource: 'scripts', action: 'read' } },
  { key: 'action:manage-config-policies', id: 'alertRules', href: '/configuration-policies', icon: Bell, permission: { resource: 'devices', action: 'read' } },
  { key: 'action:keyboard-shortcuts', id: 'keyboardShortcuts', icon: Keyboard }
];

/** Quick actions minus those of hidden features the server does not preview. */
export function visibleQuickActions<T extends Pick<QuickAction, 'feature'>>(
  actions: readonly T[],
  previewFeatures: readonly string[],
): T[] {
  return actions.filter((action) => !action.feature || !isFeatureHiddenForViewer(action.feature, previewFeatures));
}

// How many recents the empty state shows. The store keeps a few more pages so
// a typed query can still match something that scrolled off this list.
const PALETTE_RECENT_DEVICES = 5;
const PALETTE_RECENT_PAGES = 5;
const SEARCH_DEBOUNCE_MS = 200;

const pickString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const pickId = (record: Record<string, unknown>): string | undefined => {
  const candidates = [
    record.id,
    record.deviceId,
    record.scriptId,
    record.alertId,
    record.userId,
    record.settingId
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
    if (typeof candidate === 'number') return String(candidate);
  }
  return undefined;
};

const pickTitle = (record: Record<string, unknown>): string | undefined => {
  return (
    pickString(record.title) ||
    pickString(record.name) ||
    pickString(record.hostname) ||
    pickString(record.username) ||
    pickString(record.email) ||
    pickString(record.label)
  );
};

const pickDescription = (record: Record<string, unknown>): string | undefined => {
  return (
    pickString(record.description) ||
    pickString(record.summary) ||
    pickString(record.detail) ||
    pickString(record.status) ||
    pickString(record.severity)
  );
};

const pickMatch = (value: unknown): DeviceMatch | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const field = MATCH_FIELDS.find((known) => known === record.field);
  const text = pickString(record.value);
  return field && text ? { field, value: text } : undefined;
};

// A type this build does not know (a newer API) has no section: undefined, and
// the row is ignored.
const pickType = (record: Record<string, unknown>): SearchCategory | undefined => {
  const candidate = pickString(record.type) || pickString(record.category);
  if (candidate && CATEGORY_ORDER.includes(candidate as SearchCategory)) {
    return candidate as SearchCategory;
  }
  return undefined;
};

/** Parts of the search that the API could not read in time; the rest of its answer is good. */
const pickIncomplete = (payload: unknown): unknown[] => {
  const incomplete = (payload as { incomplete?: unknown } | null)?.incomplete;
  return Array.isArray(incomplete) ? incomplete : [];
};

const normalizeResults = (payload: unknown): SearchResult[] => {
  if (!payload || typeof payload !== 'object') return [];

  const data = payload as Record<string, unknown>;
  const results: SearchResult[] = [];

  const pushResult = (item: unknown, fallbackType?: SearchCategory) => {
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, unknown>;
    const type = pickType(record) ?? fallbackType;
    if (!type) return;

    const title = pickTitle(record);
    if (!title) return;

    results.push({
      id: pickId(record),
      type,
      title,
      description: pickDescription(record),
      // An older server still answers with the former address of a site.
      href: currentSiteAddress(pickString(record.href) || pickString(record.url)),
      // Only an explicit null means partner-wide; an absent key (an older API)
      // means "unknown" and gets no label.
      orgId: record.orgId === null ? null : pickString(record.orgId),
      orgName: pickString(record.orgName) ?? null,
      match: pickMatch(record.match)
    });
  };

  if (Array.isArray(data.results)) {
    data.results.forEach((item) => pushResult(item));
    return results;
  }

  CATEGORY_ORDER.forEach((category) => {
    const items = data[category];
    if (Array.isArray(items)) {
      items.forEach((item) => pushResult(item, category));
    }
  });

  return results;
};

const buildResultHref = (result: SearchResult): string => {
  if (result.href) return result.href;
  const config = CATEGORY_CONFIG[result.type];
  if (result.id && config.detailHref) return config.detailHref(result.id);
  return config.baseHref;
};

type PartnerAiFlags = { wispEnabled: boolean; aiForOfficeEnabled: boolean };
const PARTNER_AI_FLAGS_OFF: PartnerAiFlags = { wispEnabled: false, aiForOfficeEnabled: false };

/**
 * The partner's Wisp and AI for Office flags, from one GET /orgs/partners/me
 * answer (#10135). The palette mounts on every page, so it asks only once it has
 * been opened, at most once per mount while the answer is good (the shared read
 * also coalesces with the sidebar's). Partner tokens only: the route is
 * partner-level. Unknown, failed or non-partner reads as both off — an entry
 * stays hidden rather than offering what may 404 — and a failed read is retried
 * on the next open.
 */
function usePartnerAiFlags(active: boolean): PartnerAiFlags {
  const [flags, setFlags] = useState<PartnerAiFlags>(PARTNER_AI_FLAGS_OFF);
  const askedRef = useRef(false);
  const mountedRef = useRef(true);
  const jwt = useJwtClaims();
  const isPartnerToken = jwt.status === 'resolved' && jwt.claims.scope === 'partner';
  // The route also asks for organizations:read. While the rights are not known, the server decides.
  const { permissions, can } = usePermissions();
  const mayAsk = isPartnerToken && (!permissions || can('organizations', 'read'));
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!active || askedRef.current || !mayAsk) return;
    askedRef.current = true;
    getPartnersMe()
      .then((read) => {
        if (!read.ok) {
          askedRef.current = false;
          if (read.status !== 403 && read.status !== 404) {
            console.warn('[CommandPalette] partner AI flags read returned', read.status);
          }
          return;
        }
        const data = read.data as { wispEnabled?: unknown; aiForOfficeEnabled?: unknown } | null;
        if (data === null || typeof data !== 'object') {
          // getPartnersMe turns an unparseable 200 body into null: no answer,
          // not "both off" — ask again next time rather than latching off.
          askedRef.current = false;
          console.warn('[CommandPalette] partner AI flags read had no readable body');
          return;
        }
        if (!mountedRef.current) return;
        setFlags({ wispEnabled: data?.wispEnabled === true, aiForOfficeEnabled: data?.aiForOfficeEnabled === true });
      })
      .catch((err: unknown) => {
        askedRef.current = false;
        console.warn('[CommandPalette] reading partner AI flags failed', err);
      });
  }, [active, mayAsk]);
  return flags;
}

/** What the server answered for one text and customer. */
type SearchAnswer = {
  key: string;
  loading: boolean;
  error: string | null;
  results: SearchResult[];
  /**
   * Devices found by a serial number or address in a second, slower request that
   * starts when the names are shown. Drawn below everything else, so no row moves.
   */
  lateDevices: SearchResult[];
  lookup: 'idle' | 'pending' | 'failed';
  flowsFailed: boolean;
  /** Kinds of which the server has more than it answered (`lib/paletteMore`). */
  more: string[];
};

const NO_ANSWER: SearchAnswer = {
  key: '', loading: false, error: null, results: [], lateDevices: [], lookup: 'idle', flowsFailed: false, more: []
};

/** The row that opens a kind's list (`lib/paletteMore`): no result itself. */
const isMoreRow = (item: CommandItem) => item.key.startsWith('more:');

const answerKey = (text: string, orgId: string | null, narrowed: boolean) => JSON.stringify([text, orgId, narrowed]);

const pathnameOf = (path: string) => path.split('?')[0]!;

/** One entry for one page: filters make no second one. The last visit stays; two records of one address with a name each do too. */
function oncePerPage(pages: readonly RecentPage[]): RecentPage[] {
  const once: RecentPage[] = [];
  for (const page of pages) {
    const at = once.findIndex((kept) => pathnameOf(kept.path) === pathnameOf(page.path) && (!kept.name || !page.name || kept.name === page.name));
    if (at < 0) once.push(page);
    else if (!once[at]!.name && page.name) once[at] = { ...once[at]!, name: page.name };
  }
  return once;
}

/** The menu's or the catalogue's name of a page that was remembered without a title, so with its address as one. */
function listedName(path: string): { labelKey: string; name: string } | undefined {
  const entry = [...topLevelNav, ...navSections.flatMap((section) => section.items), ...footerNav, ...SETTINGS_CATALOG, ...PALETTE_VIEWS]
    .find(({ href }) => href === pathnameOf(path));
  return entry?.labelKey ? { labelKey: entry.labelKey, name: entry.name } : undefined;
}

export default function CommandPalette() {
  const { t } = useTranslation(['common', 'pages', 'settings', 'organizations', 'tickets', 'billing', 'flows']);
  // Open state lives in the ui store so the "/" shortcut (useGlobalShortcuts)
  // and any other island can open the same palette.
  const open = useUiStore((s) => s.isCommandPaletteOpen);
  const openPalette = useUiStore((s) => s.openCommandPalette);
  const closePalette = useUiStore((s) => s.closeCommandPalette);
  const togglePalette = useUiStore((s) => s.toggleCommandPalette);
  const openShortcutsHelp = useUiStore((s) => s.openShortcutsHelp);
  const recentDevices = useRecentsStore((s) => s.devices);
  const recentPages = useRecentsStore((s) => s.pages);
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  const permissions = useAuthStore((s) => s.user?.permissions);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const serviceManagementMode = useOrgStore((s) => s.serviceManagementMode);
  const fullPartnerAccess = useFullPartnerAccess();
  // #11803: the palette searches every customer the user can access. The
  // customer selected in the header only ranks its matches first (preferOrgId),
  // on every page, including catalog routes where fetchWithAuth injects no
  // ambient orgId. "This customer only" (off by default: an MSP opens Cmd+K to
  // jump anywhere) turns it back into a hard filter. The API checks both
  // against the caller's own access (#9612). null = All organizations.
  const selectedOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const customerCount = organizations.length;
  const [thisCustomerOnly, setThisCustomerOnly] = useState(false);
  // Only worth offering when there is more than one customer to choose between.
  const canNarrow = selectedOrgId !== null && customerCount > 1;
  const narrowed = canNarrow && thisCustomerOnly;
  // Read-only: the palette mounts on every page, so it must not trigger the
  // /config or autopay fetches the gate hooks fire. An unknown gate hides the
  // entry (the nav's own default), and the sidebar loads /config anyway.
  const toolSourcesEnabled = useFeaturesStore((s) => s.features.toolSources);
  const flowsEnabled = useFeaturesStore((s) => s.features.flows);
  const preAssignmentEnabled = useFeaturesStore((s) => s.features.preAssignmentEnrollment);
  const vendorUpdatesEnabled = useFeaturesStore((s) => s.features.vendorUpdates);
  // The sidebar's answer: known once it asked, never asked for here.
  const autopayEnabled = useKnownAutopayEnabled();
  const aiOperatorTasksEnabled = useFeaturesStore((s) => s.features.aiOperatorTasks);
  // Hidden features the server previews; a store read like the flags above.
  const previewFeatures = usePreviewFeatures();
  const { wispEnabled, aiForOfficeEnabled } = usePartnerAiFlags(open);
  const openAiPanel = useAiStore((s) => s.openOnPickedTab);
  // #6396: every own-session /ai/* route requires ai_sessions:use — the same
  // gate as the header's Breeze AI button and the sidebar's AI doors.
  const canUseAi = hasPermission(permissions, 'ai_sessions', 'use');
  const [modifierLabel, setModifierLabel] = useState('');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [answer, setAnswer] = useState<SearchAnswer>(NO_ANSWER);
  // One search by identifier at a time: a part of an address is slow, and the
  // server goes on with it after the text has changed.
  const identifierSlot = useRef<{ running: boolean; waiting: (() => void) | null }>({ running: false, waiting: null });
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeRowRef = useRef<HTMLButtonElement>(null);
  const scrollToActiveRow = useRef(false);
  const listId = useId();
  const rowId = (key: string) => `${listId}-${key.replace(/\s/g, '_')}`;
  /** The row that Tab is on, which is then the marked one. Null while the focus is elsewhere. */
  const focusedRowKey = useRef<string | null>(null);

  const trimmedQuery = query.trim();
  const showQuickActions = trimmedQuery.length === 0;
  const showResults = trimmedQuery.length > 0;
  // Rows of the server are shown, and can be chosen, only for the text and the
  // customer of this render: an answer for anything else counts as none.
  const isCurrent = showResults && answer.key === answerKey(trimmedQuery, selectedOrgId, narrowed);
  const { results, lateDevices, lookup: lookupState, flowsFailed, more, error: errorMessage } = isCurrent ? answer : NO_ANSWER;
  const isLoading = showResults && (!isCurrent || answer.loading);

  useEffect(() => {
    if (typeof navigator !== 'undefined') {
      setModifierLabel(modifierKey());
    }
  }, []);

  useEffect(() => {
    // Ends the search for the former text now, not when the pause is over.
    setDebouncedQuery('');
    if (!trimmedQuery) return;
    const timer = setTimeout(() => setDebouncedQuery(trimmedQuery), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmedQuery]);

  useEffect(() => {
    if (open) return;
    focusedRowKey.current = null;
    setQuery('');
    setDebouncedQuery('');
    setAnswer(NO_ANSWER);
    setActiveIndex(-1);
  }, [open]);

  const handleSelectItem = useCallback(
    (item: CommandItem) => {
      // Close first: onSelect may open another overlay (the shortcuts sheet),
      // and the store's open* actions already close the palette — but an
      // explicit close keeps a plain navigation symmetrical.
      closePalette();
      if (item.onSelect) {
        item.onSelect();
        return;
      }
      if (item.href && typeof window !== 'undefined') {
        // Same page, different fragment (Partner Settings sections): Astro's
        // router would pushState without a hashchange, so the page would not
        // switch sections. Assign the hash instead (see samePageHashClick.ts).
        const target = new URL(item.href, window.location.href);
        if (
          item.href.includes('#') &&
          target.origin === window.location.origin &&
          target.pathname === window.location.pathname &&
          target.search === window.location.search
        ) {
          // A dialog of the Devices page opens over the list as it is filtered.
          const dialog = target.pathname === '/devices' ? dialogInHash(target.hash) : null;
          if (dialog) setDevicesDialogHash(dialog);
          else window.location.hash = target.hash;
          seedRouterHistoryState();
          return;
        }
        void navigateTo(item.href);
      }
    },
    [closePalette]
  );

  const quickActionItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = visibleQuickActions(QUICK_ACTIONS, previewFeatures)
      .filter(({ permission }) => !permission || hasPermission(permissions, permission.resource, permission.action))
      .map((action) => ({
      key: action.key,
      title: t(/* i18n-dynamic */ `layout.search.actions.${action.id}`),
      description: t(/* i18n-dynamic */ `layout.search.actions.${action.id}Description`),
      href: action.href,
      onSelect: action.id === 'keyboardShortcuts' ? openShortcutsHelp : undefined,
      icon: action.icon,
      kind: 'action'
    }));
    // #10135: the two AI doors. "Ask Breeze AI" opens the side panel (open, not
    // the header button's toggle, so an open panel stays open); "Open Wisp"
    // only when the server has Wisp on.
    if (canUseAi) {
      items.push({
        key: 'action:ask-breeze-ai',
        title: t('layout.search.actions.askBreezeAi'),
        description: t('layout.search.actions.askBreezeAiDescription'),
        onSelect: () => {
          void openAiPanel();
          // On a page that holds the chat itself, its own field has the focus.
          if (useAiStore.getState().isOpen) requestDockFocus();
        },
        icon: MessageSquare,
        kind: 'action'
      });
      if (wispEnabled) {
        items.push({
          key: 'action:open-wisp',
          title: t('layout.search.actions.wispHome'),
          description: t('layout.search.actions.wispHomeDescription'),
          href: '/wisp',
          icon: Sparkles,
          kind: 'action'
        });
      }
    }
    return items;
  }, [canUseAi, openAiPanel, openShortcutsHelp, permissions, t, wispEnabled, previewFeatures]);

  // Recents come from the shared store (sidebar shows the same devices).
  const recentDeviceItems = useMemo<CommandItem[]>(
    () =>
      recentDevices.map((device) => ({
        key: `recent-device:${device.id}`,
        title: device.name,
        href: `/devices/${device.id}`,
        icon: Monitor,
        kind: 'recent',
        category: 'devices'
      })),
    [recentDevices]
  );

  // A recent page under a hidden, un-previewed feature is not offered (#13308).
  const recentPageItems = useMemo<CommandItem[]>(
    () =>
      oncePerPage(recentPages.filter((page) => !isHrefHidden(page.path, previewFeatures))).flatMap((page) => {
        const listed = page.title.startsWith('/') ? listedName(page.path) : undefined;
        // An address is never the text: what has no other name is left out.
        const title = !page.title.startsWith('/') ? page.title
          : listed && t(/* i18n-dynamic */ listed.labelKey, { defaultValue: listed.name });
        if (!page.name && !title) return [];
        return [{
          key: `recent-page:${page.path}`,
          // A detail page shows its item's name, with the page kind underneath.
          title: page.name ?? title!,
          description: page.name ? title : undefined,
          href: page.path,
          icon: Clock,
          kind: 'recent' as const
        }];
      }),
    [recentPages, previewFeatures, t]
  );

  // Instant local matches while the server round-trip is still in flight.
  const matchesQuery = useCallback(
    (item: CommandItem) => {
      const needle = trimmedQuery.toLowerCase();
      return (
        item.title.toLowerCase().includes(needle) ||
        (item.description?.toLowerCase().includes(needle) ?? false)
      );
    },
    [trimmedQuery]
  );

  const localRecentMatches = useMemo<CommandItem[]>(() => {
    if (!trimmedQuery) return [];
    // A list is also found by its address (its filters), which is not shown; a named record is not, by its id.
    const inAddress = (item: CommandItem) => !item.description && item.href?.toLowerCase().includes(trimmedQuery.toLowerCase());
    return [...recentDeviceItems.filter(matchesQuery), ...recentPageItems.filter((item) => matchesQuery(item) || inAddress(item))];
  }, [matchesQuery, recentDeviceItems, recentPageItems, trimmedQuery]);

  // #10196: quick actions are searchable too ("breeze ai", "open wisp"). Built
  // from quickActionItems, so the ai_sessions:use and Wisp gates still apply.
  const localActionMatches = useMemo<CommandItem[]>(() => {
    if (!trimmedQuery) return [];
    return quickActionItems.filter(matchesQuery);
  }, [matchesQuery, quickActionItems, trimmedQuery]);

  // What the nav's gates see for this user, shared by the page and settings
  // results and by the record kinds hidden with their nav entry.
  const jwt = useJwtClaims();
  const scope = jwt.status === 'resolved' ? jwt.claims.scope : null;
  // Which technicians may open the holding area only the server knows; asked
  // while the palette is open, as the sidebar asks it.
  const holdingAreaTriage = useHoldingAreaTriage(
    open
      && preAssignmentEnabled
      && scope === 'partner'
      && canManagePartnerWide === false
      && hasPermission(permissions, 'devices', 'write')
  );
  // Hidden until the answer; a failed read leaves the page offered, as its tab is.
  const mlFlags = useMlFeatureFlags(undefined, {
    enabled: open && hasPermission(permissions, 'alerts', 'read'),
    maxAgeMs: 60_000
  });
  const alertCorrelationEnabled = mlFlags.loaded && !mlFlags.isDisabled('ml.alert_correlation.enabled');
  const gateCtx = useMemo<NavGateContext>(() => ({
    isPlatformAdmin,
    permissions,
    getScope: () => scope,
    toolSourcesEnabled,
    flowsEnabled,
    aiOperatorTasksEnabled,
    // Read on first open, never at mount (usePartnerAiFlags).
    aiForOfficeEnabled,
    wispEnabled,
    serviceManagementMode,
    canManagePartnerWide,
    previewFeatures,
    autopayEnabled,
    preAssignmentEnabled,
    holdingAreaTriage,
    vendorUpdatesEnabled,
    alertCorrelationEnabled,
  }), [autopayEnabled, preAssignmentEnabled, holdingAreaTriage, vendorUpdatesEnabled, alertCorrelationEnabled, isPlatformAdmin, permissions, canManagePartnerWide, scope, toolSourcesEnabled, flowsEnabled, aiOperatorTasksEnabled, aiForOfficeEnabled, wispEnabled, serviceManagementMode, previewFeatures]);

  // Flows are asked for and shown only while the menu links to them: the one
  // Automations entry is visible and the server has flows on (navItemHref).
  const offersFlows = flowsEnabled === true && isNavEntryVisible('/jobs', gateCtx);

  useEffect(() => {
    if (!open || !debouncedQuery) return;

    const key = answerKey(debouncedQuery, selectedOrgId, narrowed);
    let isActive = true;
    const update = (patch: Partial<SearchAnswer>) => {
      if (isActive) setAnswer((prev) => (prev.key === key ? { ...prev, ...patch } : prev));
    };
    // Drop the previous query's results now, not when the new ones land:
    // anything still in `results` stays keyboard-selectable, so it must not
    // be something the user can no longer see.
    setAnswer({ ...NO_ANSWER, key, loading: true });

    const lookup = identifierLookup(debouncedQuery);
    const slot = identifierSlot.current;
    // While another search by identifier runs, the names do not wait for it.
    const identifiersWithNames = lookup === 'at-once' && !slot.running;
    const releaseSlot = () => {
      slot.running = false;
      const next = slot.waiting;
      slot.waiting = null;
      next?.();
    };

    const findByIdentifier = async (params: URLSearchParams, shown: Set<string>, namesMore: string[]) => {
      slot.running = true;
      try {
        const response = await fetchWithAuth(`/search?${params.toString()}`, {
          orgIdOverride: narrowed ? selectedOrgId : null,
        });
        if (!response.ok) throw new Error(`Search by identifier answered ${response.status}`);
        const payload = await response.json();
        update({
          // The answer holds the names again: only what an identifier found is new.
          lateDevices: normalizeResults(payload).filter((result) => result.type === 'devices' && result.match && !shown.has(`devices:${result.id}`)),
          lookup: pickIncomplete(payload).includes('identifiers') ? 'failed' : 'idle',
          more: [...namesMore, ...pickMore(payload).filter((kind) => kind === 'identifiers')],
        });
      } catch (error: unknown) {
        if (isActive) console.warn('[CommandPalette] search by identifier failed', error);
        update({ lookup: 'failed' });
      } finally {
        releaseSlot();
      }
    };

    const performSearch = async () => {
      if (identifiersWithNames) slot.running = true;
      try {
        const params = new URLSearchParams({ q: debouncedQuery });
        const hinted = Boolean(selectedOrgId && !narrowed);
        if (hinted) params.set('preferOrgId', selectedOrgId!);
        // An older API ignores both and answers by name, without flows.
        if (identifiersWithNames) params.set('deviceFields', 'identifiers');
        if (offersFlows) params.set('include', 'flows');
        // orgIdOverride null = never inject the ambient org: the header's
        // customer must not silently narrow the search.
        let response = await fetchWithAuth(`/search?${params.toString()}`, {
          orgIdOverride: narrowed ? selectedOrgId : null,
        });
        if (!isActive) return;
        // The hint is optional: a stale or revoked header customer must not
        // block a search the user did not narrow. Ask once more without it.
        if (hinted && response.status === 403) {
          params.delete('preferOrgId');
          response = await fetchWithAuth(`/search?${params.toString()}`, { orgIdOverride: null });
          if (!isActive) return;
        }

        if (!response.ok) {
          // A 403 on a narrowed search is the server refusing that org (a
          // stale or revoked selection, #9612), not a dead session.
          if (response.status === 403 && narrowed) {
            update({ loading: false, error: "You don't have access to the selected organization." });
            return;
          }
          // Auth errors mean an expired/absent session, not "no matches" — say
          // so explicitly instead of rendering the empty-results copy, which
          // would imply the data is gone.
          if (response.status === 401 || response.status === 403) {
            update({ loading: false, error: 'Your session expired. Sign in to search.' });
            return;
          }
          throw new Error('Search failed');
        }

        const payload = await response.json();
        if (!isActive) return;
        const found = normalizeResults(payload);
        const incomplete = pickIncomplete(payload);
        const lookupFollows = lookup !== 'none' && !identifiersWithNames;
        update({
          results: found,
          loading: false,
          lookup: lookupFollows ? 'pending' : incomplete.includes('identifiers') ? 'failed' : 'idle',
          flowsFailed: incomplete.includes('flows'),
          more: pickMore(payload),
        });
        if (lookupFollows) {
          params.delete('include');
          params.set('deviceFields', 'identifiers');
          const shown = new Set(found.map((result) => `${result.type}:${result.id}`));
          const start = () => { void findByIdentifier(params, shown, pickMore(payload)); };
          // Only the newest text waits: a change of the text empties the place.
          if (slot.running) slot.waiting = start;
          else start();
        }
      } catch {
        update({ loading: false, results: [], error: 'Unable to load search results.' });
      } finally {
        if (identifiersWithNames) releaseSlot();
      }
    };

    void performSearch();

    return () => {
      isActive = false;
      slot.waiting = null;
    };
  }, [debouncedQuery, open, selectedOrgId, narrowed, offersFlows]);

  // Pages and settings results are built client-side (`paletteIndex`), gated
  // like the nav and matched instantly, so they never wait on (or depend on)
  // the server.
  const { pageItems, settingsItems, settingsFirst } = useMemo<{ pageItems: CommandItem[]; settingsItems: CommandItem[]; settingsFirst: boolean }>(() => {
    // Also while the server renders the header, where there is no location to read.
    if (!trimmedQuery) return { pageItems: [], settingsItems: [], settingsFirst: false };
    const translate = (key: string, fallback: string, values?: Record<string, string>) =>
      t(/* i18n-dynamic */ key, { defaultValue: fallback, ...values }) as string;
    const found = searchPalette(trimmedQuery, gateCtx, translate, {
      // The open record's tabs. Read per search: the palette stays mounted while pages change.
      pathname: window.location.pathname,
      organizationId: selectedOrgId,
      organizationName: (id) => organizations.find((org) => org.id === id)?.name
    });
    const toItem = (category: 'pages' | 'settings') => (hit: PaletteIndexHit): CommandItem => ({
      key: `result:${category}:${hit.id}`,
      title: hit.title,
      description: hit.description || undefined,
      href: hit.href,
      icon: CATEGORY_CONFIG[category].icon,
      kind: 'result',
      category
    });
    return {
      pageItems: found.pages.map(toItem('pages')),
      settingsItems: found.settings.map(toItem('settings')),
      settingsFirst: found.settingsFirst
    };
  }, [trimmedQuery, gateCtx, selectedOrgId, organizations, t]);

  const { resultItemsByCategory, lateDeviceItems } = useMemo(() => {
    const grouped = CATEGORY_ORDER.reduce((acc, category) => {
      acc[category] = [];
      return acc;
    }, {} as Record<SearchCategory, CommandItem[]>);

    // Label results with their customer whenever more than one could be in
    // play: the user has several customers, or (org list not loaded yet) the
    // results themselves span several. Never on a narrowed search.
    const resultOrgs = new Set([...results, ...lateDevices].map((r) => r.orgId).filter((id): id is string => typeof id === 'string'));
    // The organization record's tabs this user would see there (#14527), from
    // the record's own registry and gate, minus Overview: the result opens it.
    const orgRecordTabs = visibleOrgRecordTabs(permissions, serviceManagementMode, fullPartnerAccess).filter((tab) => tab !== 'overview');
    const showOrgLabels = !narrowed && (customerCount > 1 || resultOrgs.size > 1);

    // Tickets are offered only while the nav offers Tickets (#12752).
    const showTickets = isNavEntryVisible(CATEGORY_CONFIG.tickets.baseHref, gateCtx);

    const toItem = (result: SearchResult, index: number): CommandItem => {
      // A ticket without a readable status name carries its core status code:
      // say it as the ticket list does. A flow always carries its status code.
      const coreStatus = result.type === 'tickets' ? ticketStatusSchema.safeParse(result.description).data : undefined;
      let description = result.description;
      if (coreStatus) description = t(/* i18n-dynamic */ `ticketQueueList.status.${coreStatus}`, { ns: 'tickets' });
      if (result.type === 'flows' && description) {
        description = t(/* i18n-dynamic */ `status.${description}`, { ns: 'flows', defaultValue: description });
      }
      // First in the line, so that a long line does not cut it off.
      if (result.match) {
        const reason = t(/* i18n-dynamic */ `layout.search.match.${result.match.field}`, { value: result.match.value });
        description = [reason, description].filter(Boolean).join(' · ');
      }
      return {
        key: `result:${result.type}:${result.id ?? `${result.title}-${index}`}`,
        title: result.title,
        description,
        href: buildResultHref(result),
        icon: CATEGORY_CONFIG[result.type].icon,
        kind: 'result',
        category: result.type,
        // What belongs to every customer says so also in a search narrowed to one.
        orgLabel: result.orgId === null
          ? t('layout.search.partnerWide')
          : showOrgLabels ? result.orgName ?? undefined : undefined
      };
    };

    const onlyOneOrganization = !more.includes('organizations') && results.filter((result) => result.type === 'organizations').length === 1;
    results.forEach((result, index) => {
      // The server no longer owns settings results; ignore any from an older API.
      if (result.type === 'settings' || result.type === 'pages') return;
      if (result.type === 'tickets' && !showTickets) return;
      if (result.type === 'flows' && !offersFlows) return;
      const item = toItem(result, index);
      const { key, href } = item;
      grouped[result.type].push(item);
      // The only organization found offers its record's tabs, each found from its name.
      // Of several, the tabs would push the next organization out of sight.
      if (result.type === 'organizations' && result.id && onlyOneOrganization) {
        orgRecordTabs.forEach((tab) => {
          grouped.organizations.push({
            key: `${key}#${tab}`,
            title: `${result.title} · ${t(/* i18n-dynamic */ `orgRecord.tabs.${tab}`, { ns: 'organizations' })}`,
            href: `${href}#${tab}`,
            icon: CATEGORY_CONFIG.organizations.icon,
            kind: 'result',
            category: 'organizations',
            subResult: true
          });
        });
      }
      // A site offers its record's tabs, each found from the site's name.
      if (result.type === 'sites' && result.id) {
        SITE_RECORD_TABS.forEach(({ hash, labelKey }) => {
          grouped.sites.push({
            key: `${key}#${hash}`,
            title: `${result.title} · ${t(/* i18n-dynamic */ labelKey)}`,
            href: `${href}#${hash}`,
            icon: CATEGORY_CONFIG.sites.icon,
            kind: 'result',
            category: 'sites',
            subResult: true
          });
        });
      }
    });

    const late = lateDevices.map(toItem);
    const foundByMac = [...results, ...lateDevices].some((result) => result.match?.field === 'macAddress');
    // The last row of a kind of which there is more: its list, with this search.
    more.forEach((kind) => {
      const href = listWithSearch(kind, trimmedQuery);
      if (!href || (kind === 'tickets' && !showTickets)) return;
      // Found later, they have a section of their own; found with the names, one row is for both.
      const byIdentifier = kind === 'identifiers';
      if (byIdentifier && (foundByMac || (late.length === 0 && more.includes('devices')))) return;
      const rows = !byIdentifier ? grouped[kind as SearchCategory] : late.length > 0 ? late : grouped.devices;
      // A list shows the header's customer; this search covered all of them.
      const inAll = canNarrow && !narrowed && kind !== 'organizations';
      rows.push({
        key: `more:${kind}`,
        title: t(/* i18n-dynamic */ `layout.search.more.${byIdentifier ? 'devices' : kind}`, { text: trimmedQuery }),
        description: inAll ? t('layout.org.allOrganizations') : undefined,
        href,
        onSelect: inAll ? () => void openInAllOrganizations(href, t('layout.org.toast.showingAll')) : undefined,
        icon: Search,
        kind: 'result'
      });
    });

    grouped.pages = pageItems;
    grouped.settings = settingsItems;
    return { resultItemsByCategory: grouped, lateDeviceItems: late };
  }, [results, lateDevices, more, trimmedQuery, canNarrow, offersFlows, pageItems, settingsItems, narrowed, customerCount, permissions, serviceManagementMode, fullPartnerAccess, gateCtx, t]);

  const { sections, selectableItems, indexByKey } = useMemo(() => {
    const builtSections: Section[] = [];
    const selectable: CommandItem[] = [];
    const indexMap = new Map<string, number>();

    const pushSection = (section: Section) => {
      if (section.items.length === 0) return;
      builtSections.push(section);
      section.items.forEach((item) => {
        indexMap.set(item.key, selectable.length);
        selectable.push(item);
      });
    };

    if (showQuickActions) {
      // Most recent first so Cmd+K, Enter is "take me back to what I was doing".
      pushSection({
        id: 'recent-devices',
        label: 'Recent devices',
        icon: Monitor,
        items: recentDeviceItems.slice(0, PALETTE_RECENT_DEVICES)
      });
      pushSection({
        id: 'recent-pages',
        label: 'Recently visited',
        icon: Clock,
        items: recentPageItems.slice(0, PALETTE_RECENT_PAGES)
      });
      pushSection({
        id: 'quick-actions',
        label: 'Quick actions',
        icon: Zap,
        items: quickActionItems
      });
    }

    if (showResults) {
      // First, so typing an action's name and pressing Enter runs it.
      pushSection({
        id: 'quick-actions',
        label: 'Quick actions',
        icon: Zap,
        items: localActionMatches
      });
      pushSection({
        id: 'recent',
        label: 'Recent',
        icon: Clock,
        items: localRecentMatches
      });
      const local: SearchCategory[] = settingsFirst ? ['settings', 'pages'] : ['pages', 'settings'];
      // The two local sections keep their places; the better match takes the first.
      const order = CATEGORY_ORDER.map((category) => (category === 'pages' || category === 'settings' ? local.shift()! : category));
      order.forEach((category) => {
        const items = resultItemsByCategory[category];
        if (items.length === 0) return;
        pushSection({
          id: category,
          label: CATEGORY_CONFIG[category].label,
          labelKey: SECTION_LABEL_KEYS[category],
          icon: CATEGORY_CONFIG[category].icon,
          items,
          // The row of the tickets opens only the open ones.
          cut: (category === 'tickets' || !items.some(isMoreRow))
            && (more.includes(category) || (category === 'devices' && lateDeviceItems.length === 0 && more.includes('identifiers')))
        });
      });
      // Last, because it arrives last: nothing the user reads or has marked moves.
      pushSection({
        id: 'devices-by-identifier',
        label: 'Devices by address or serial number',
        icon: Monitor,
        items: lateDeviceItems,
        cut: more.includes('identifiers') && !lateDeviceItems.some(isMoreRow)
      });
    }

    return { sections: builtSections, selectableItems: selectable, indexByKey: indexMap };
  }, [
    localActionMatches,
    lateDeviceItems,
    more,
    localRecentMatches,
    quickActionItems,
    recentDeviceItems,
    recentPageItems,
    resultItemsByCategory,
    settingsFirst,
    showQuickActions,
    showResults
  ]);

  const activeItemKey = selectableItems[activeIndex]?.key;

  // An answer that arrives late can put rows above the one that Tab is on, or
  // take it away: the mark stays on the row with the focus.
  useLayoutEffect(() => {
    if (!open || focusedRowKey.current === null) return;
    const index = indexByKey.get(focusedRowKey.current);
    if (index === undefined) inputRef.current?.focus();
    else setActiveIndex(index);
  }, [open, indexByKey]);

  // The list is higher than its box, on a phone more than elsewhere: the arrow
  // keys must not mark a row that nobody sees.
  useEffect(() => {
    if (!scrollToActiveRow.current) return;
    scrollToActiveRow.current = false;
    activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeItemKey]);

  useEffect(() => {
    if (!open) return;
    if (selectableItems.length === 0) {
      setActiveIndex(-1);
      return;
    }
    setActiveIndex((prev) => {
      if (prev < 0) return 0;
      if (prev >= selectableItems.length) return selectableItems.length - 1;
      return prev;
    });
  }, [open, selectableItems.length]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && typeof event.key === 'string' && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        togglePalette();
      }
    };
    window.addEventListener('keydown', handleShortcut);
    return () => window.removeEventListener('keydown', handleShortcut);
  }, [togglePalette]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      // Alt/Option + 1–9 opens the numbered item. Matched on the physical key:
      // Option+digit on a Mac produces a symbol ("¡", "™", "£") in event.key.
      // Plain digits keep typing into the search box; Alt+digit never does,
      // even with no item at that number.
      const digit = /^Digit([1-9])$/.exec(event.code);
      if (digit && event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        const item = selectableItems[Number(digit[1]) - 1];
        if (item) handleSelectItem(item);
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        // The field reads out the row that it names as marked.
        inputRef.current?.focus();
        scrollToActiveRow.current = true;
        setActiveIndex((prev) =>
          selectableItems.length === 0 ? -1 : (prev + 1) % selectableItems.length
        );
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        inputRef.current?.focus();
        scrollToActiveRow.current = true;
        setActiveIndex((prev) =>
          selectableItems.length === 0
            ? -1
            : (prev - 1 + selectableItems.length) % selectableItems.length
        );
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        const activeItem = selectableItems[activeIndex];
        if (activeItem) {
          handleSelectItem(activeItem);
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closePalette();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeIndex, closePalette, handleSelectItem, open, selectableItems]);

  return (
    <>
      {/* Compact icon trigger on phones (no physical keyboard, space is tight);
          the full search bar takes over at sm+. Both open the same palette. */}
      <button
        type="button"
        onClick={openPalette}
        className="flex h-9 w-9 items-center justify-center rounded-md border bg-background text-muted-foreground hover:bg-muted/40 focus:outline-hidden focus:ring-2 focus:ring-ring xl:hidden"
        aria-label={t('actions.search')}
      >
        <Search className="h-4 w-4 shrink-0" />
      </button>
      <button
        type="button"
        onClick={openPalette}
        className="hidden h-9 w-full min-w-0 items-center gap-2 rounded-md border bg-background px-3 text-sm text-muted-foreground hover:bg-muted/40 focus:outline-hidden focus:ring-2 focus:ring-ring xl:flex"
        aria-label={t('actions.search')}
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate whitespace-nowrap text-left">{t('layout.search.prompt')}</span>
        <span className="shrink-0 rounded border bg-muted px-1.5 py-0.5 text-[11px] font-semibold uppercase text-foreground/70">
          {modifierLabel ? `${modifierLabel}+K` : 'K'}
        </span>
      </button>

      {open && (
        <Dialog open onClose={closePalette} title={t('layout.search.prompt')} maxWidth="2xl" alignTop className="overflow-hidden">
          <div onFocus={(event) => { focusedRowKey.current = (event.target as HTMLElement).dataset.rowKey ?? null; }}>
            <div className="flex items-center gap-3 border-b px-4 py-3">
              <Search className="h-4 w-4 text-muted-foreground" />
              <input
                ref={inputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('layout.search.placeholder')}
                aria-label={t('layout.search.placeholder')}
                aria-autocomplete="list"
                aria-controls={sections.length > 0 ? listId : undefined}
                aria-activedescendant={activeItemKey ? rowId(activeItemKey) : undefined}
                className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-hidden"
              />
              <span className="rounded border px-2 py-0.5 text-[11px] font-semibold uppercase text-foreground/70">
                Esc
              </span>
            </div>

            {canNarrow && (
              <label className="flex w-fit cursor-pointer items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  data-testid="palette-this-customer-only"
                  checked={thisCustomerOnly}
                  onChange={(event) => {
                    setThisCustomerOnly(event.target.checked);
                    // Keep typing in the search box after a click on the toggle.
                    inputRef.current?.focus();
                  }}
                  className="h-3.5 w-3.5 accent-primary"
                />
                {t('layout.search.thisCustomerOnly')}
              </label>
            )}

            <div className="max-h-[60vh] overflow-y-auto">
              {isLoading && (
                <div className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t('layout.search.searching')}
                </div>
              )}

              {errorMessage && (
                <div role="alert" className="px-4 py-3 text-sm text-destructive">
                  {errorMessage}
                </div>
              )}

              {!isLoading && sections.length === 0 && !showResults && (
                <div className="px-4 py-6 text-sm text-muted-foreground">
                  {t('layout.search.startTyping')}
                </div>
              )}

              {/* Rendered while loading too: local recent matches are already
                  selectable, so they must stay visible under the spinner. */}
              {sections.length > 0 && (
              <div id={listId} role="listbox" aria-label={t('layout.search.prompt')} className="border-t first:border-t-0">
              {sections.map((section) => (
                  <div key={section.id} role="group" aria-labelledby={`${listId}-section-${section.id}`} aria-describedby={section.cut ? `${listId}-cut-${section.id}` : undefined} data-testid={`palette-section-${section.id}`} className="border-t first:border-t-0">
                    <div
                      id={`${listId}-section-${section.id}`}
                      role="presentation"
                      data-testid="palette-section-heading"
                      className="flex items-center gap-2 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                    >
                      <section.icon className="h-4 w-4" />
                      {t(/* i18n-dynamic */ section.labelKey ?? `layout.search.sections.${section.id}`, { defaultValue: section.label })}
                    </div>
                    <div role="presentation" className="space-y-1 px-2 pb-2">
                      {section.items.map((item) => {
                        const isActive = item.key === activeItemKey;
                        const itemIndex = indexByKey.get(item.key) ?? -1;
                        return (
                          <div key={item.key} id={rowId(item.key)} role="option" aria-selected={isActive}>
                          <button
                            type="button"
                            data-row-key={item.key}
                            onFocus={() => setActiveIndex(itemIndex)}
                            data-testid={item.subResult ? 'palette-sub-result' : undefined}
                            ref={isActive ? activeRowRef : undefined}
                            // Not onMouseEnter: that also fires when the list scrolls under
                            // a pointer at rest, and would take the mark from the keyboard.
                            onMouseMove={() => {
                              if (itemIndex >= 0) {
                                setActiveIndex(itemIndex);
                                if (focusedRowKey.current !== null && focusedRowKey.current !== item.key) inputRef.current?.focus();
                              }
                            }}
                            onClick={() => handleSelectItem(item)}
                            className={cn(
                              'flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition',
                              item.subResult && 'pl-9',
                              isActive
                                ? 'bg-primary text-primary-foreground'
                                : 'hover:bg-muted'
                            )}
                          >
                            <item.icon
                              className={cn(
                                'h-4 w-4 shrink-0',
                                isActive ? 'text-primary-foreground' : 'text-muted-foreground'
                              )}
                            />
                            <div className="min-w-0 flex-1">
                              <div data-testid="palette-item-title" className="wrap-anywhere font-medium">{item.title}</div>
                              {item.orgLabel && (
                                <div
                                  data-testid="palette-item-org"
                                  className={cn('wrap-anywhere text-xs', isActive ? 'text-primary-foreground/90' : 'text-muted-foreground')}
                                >
                                  {item.orgLabel}
                                </div>
                              )}
                              {item.description && (
                                <div
                                  className={cn(
                                    'truncate text-xs',
                                    isActive ? 'text-primary-foreground/80' : 'text-muted-foreground'
                                  )}
                                >
                                  {item.description}
                                </div>
                              )}
                            </div>
                            {itemIndex >= 0 && itemIndex < 9 && (
                              <kbd
                                aria-hidden="true"
                                data-testid="palette-item-number"
                                className={cn(
                                  'shrink-0 rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold',
                                  isActive
                                    ? 'border-primary-foreground/40 text-primary-foreground/90'
                                    : 'bg-muted text-foreground/70'
                                )}
                              >
                                {itemIndex + 1}
                              </kbd>
                            )}
                          </button>
                          </div>
                        );
                      })}
                    </div>
                    {section.cut && (
                      <div id={`${listId}-cut-${section.id}`} role="presentation" className="px-5 pb-3 text-xs text-muted-foreground">
                        {t('layout.search.more.first', { shown: section.items.filter((item) => !item.subResult && !isMoreRow(item)).length })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              )}

              {/* Always there while searching: a live region has to exist before its text changes. */}
              {showResults && (
                <div role="status" data-testid="palette-lookup-status" className="sr-only">
                  {lookupState === 'pending'
                    ? t('layout.search.searchingIdentifiers')
                    : lateDevices.length > 0
                      ? `${t('layout.search.sections.devices-by-identifier')}: ${lateDevices.length}`
                      : null}
                </div>
              )}

              {lookupState === 'pending' && (
                <div
                  data-testid="palette-lookup-pending"
                  className="flex items-center gap-2 border-t px-4 py-3 text-sm text-muted-foreground first:border-t-0"
                >
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t('layout.search.searchingIdentifiers')}
                </div>
              )}

              {(lookupState === 'failed' || flowsFailed) && (
                <div role="alert" className="border-t px-4 py-3 text-sm text-destructive first:border-t-0">
                  {[
                    lookupState === 'failed' && t('layout.search.identifiersFailed'),
                    flowsFailed && t('layout.search.flowsFailed')
                  ].filter(Boolean).join(' ')}
                </div>
              )}

              {showResults && !isLoading && lookupState === 'idle' && !flowsFailed && sections.length === 0 && !errorMessage && (
                <div className="px-4 py-6 text-sm text-muted-foreground">
                  {t('layout.search.noResults')}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between border-t px-4 py-2 text-xs text-muted-foreground">
              <span>
                {t('layout.search.navigationHint')}
                {' · '}
                {t('layout.search.numberHint', { mod: modifierLabel === 'Cmd' ? '⌥' : 'Alt+' })}
              </span>
              <span>{t('layout.search.closeHint')}</span>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
