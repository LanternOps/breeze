import { Fragment, useState, useCallback, useMemo, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MessageSquare,
  LayoutDashboard,
  Monitor,
  Radar,
  FileCode,
  Bell,
  ShieldAlert,
  Terminal,
  FileText,
  FileSignature,
  Receipt,
  CreditCard,
  Tags,
  FileSpreadsheet,
  Building,
  Building2,
  Settings,
  ListChecks,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronsLeft,
  ChevronsDownUp,
  ShieldCheck,
  ClipboardList,
  KeyRound,
  LayoutTemplate,
  Package,
  Plug,
  Network,
  HardDrive,
  BarChart3,
  BrainCircuit,
  Bot,
  History,
  Activity,
  Layers,
  ScrollText,
  Download,
  ClipboardCheck,
  ScanSearch,
  ArrowRightLeft,
  Usb,
  Ticket,
  X,
  Cloud,
  ShieldEllipsis,
  UserCheck,
  UserX,
  Clock,
  Ban,
  Boxes,
  Bug,
  Puzzle,
  LayoutGrid,
  MapPin,
  Cpu,
  TrendingUp,
  Power,
  ServerCog,
  Inbox,
  Sparkles,
  Workflow,
  Lock,
  Printer,
  FlaskConical,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useUiStore } from '../../stores/uiStore';
import { useRecentsStore, selectRecentEntries } from '../../stores/recentsStore';
import { RECENT_ENTRY_ICONS } from './recentEntryIcons';
import { SIDEBAR_CYCLE_MODE_EVENT } from '../../lib/keyboard/useGlobalShortcuts';
import type { PermissionGrant } from '@breeze/shared';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { getPartnersMe } from '../../lib/api/partnersMe';
import { SERVICE_MANAGEMENT_MODES, useOrgStore, type ServiceManagementMode } from '../../stores/orgStore';
import { navItemHref } from '../../lib/navGates';
import { useToolSourcesGate, useFlowsGate, usePreAssignmentGate, useAiOperatorTasksGate } from '../../stores/featuresStore';
import { useHoldingAreaTriage } from '../../lib/holdingAreaAccess';
import { hasPermission } from '../../lib/permissions';
import { useAutopayEnabled } from '../../lib/autopayVisibility';
import { isNavGateVisible, type NavGateContext } from '../../lib/navGates';
import { SETTINGS_CATALOG, sidebarSettingsEntries, type SettingsGroup } from '../../lib/settingsCatalog';
import { WEB_VERSION } from '../../lib/version';
import { semverCompare, type BetaFeatureKey, type FeatureKey } from '@breeze/shared';
import MaturityBadge from '../shared/MaturityBadge';
import { usePreviewFeatures } from '../../lib/featureMaturity';
import { getJwtClaims } from '../../lib/authScope';
import { REOPEN_EVENT } from '../whatsNew/WhatsNewSplash';
import BrandHeader from './BrandHeader';
import RailSectionFlyout from './RailSectionFlyout';
import { tabbableNodes } from '../shared/tabbable';
import { ENABLE_EDR_INTEGRATIONS } from '../../lib/featureFlags';
import { useExtensionNavigation } from '../extensions/useExtensionNavigation';
import '../../lib/i18n';
import { URL_CHANGE_EVENT } from '../../lib/replaceUrl';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import { ticketTypeFromHash } from '../tickets/ticketFilterQuery';
import type { TicketType } from '../tickets/ticketType';

interface SidebarProps {
  currentPath?: string;
}

type SidebarMode = 'open' | 'hover' | 'collapsed';
/** Where a nav link renders: the desktop sidebar (labels follow its mode), the
 *  mobile drawer, or a rail section's flyout (both always labelled). */
type NavSurface = 'sidebar' | 'mobile' | 'flyout';

// ---------------------------------------------------------------------------
// Hash tracking (#7900 W3): the Service Desk's typed entries share `/tickets`
// and differ only by `#type=<type>`, so active state needs the live hash.
// `history.replaceState` (what `replaceUrl` uses) fires neither hashchange nor
// popstate, hence the explicit `breeze:urlchange` event. Starts '' so the first
// client render matches SSR, then adopts `window.location.hash` on mount so a
// deep link `/tickets#type=problem` highlights the right entry.
// ---------------------------------------------------------------------------
function useCurrentHash(): string {
  const [hash, setHash] = useState('');
  useEffect(() => {
    const update = () => setHash(window.location.hash);
    update();
    window.addEventListener('hashchange', update);
    window.addEventListener('popstate', update);
    window.addEventListener(URL_CHANGE_EVENT, update);
    document.addEventListener('astro:after-swap', update);
    return () => {
      window.removeEventListener('hashchange', update);
      window.removeEventListener('popstate', update);
      window.removeEventListener(URL_CHANGE_EVENT, update);
      document.removeEventListener('astro:after-swap', update);
    };
  }, []);
  return hash;
}

// ---------------------------------------------------------------------------
// Path tracking (reactive across Astro View Transitions)
// ---------------------------------------------------------------------------
// useEffect-based: cleaned up on unmount, schedules normal async React updates
// so it can't conflict with concurrent island hydration (unlike useSyncExternalStore
// which forces SyncLane renders that can clear the dispatcher mid-transition).
function useCurrentPath(initialPath: string): string {
  const [path, setPath] = useState(initialPath);
  useEffect(() => {
    const update = () => setPath(window.location.pathname);
    document.addEventListener('astro:after-swap', update);
    window.addEventListener('popstate', update);
    return () => {
      document.removeEventListener('astro:after-swap', update);
      window.removeEventListener('popstate', update);
    };
  }, []);
  return path;
}

// ---------------------------------------------------------------------------
// Sidebar scroll-position persistence across Astro View Transitions
// ---------------------------------------------------------------------------
// The sidebar island is rendered with `transition:persist`, but the scrollable
// nested `<nav>` is not covered by Astro's viewport-level scroll restoration —
// it lands back at scrollTop=0 after every swap (#1714). We capture the live
// scrollTop on `astro:before-swap` and reapply it on `astro:after-swap` so the
// item the user just clicked (and its neighbours) stay in view.
//
// Returns a ref to attach to the scrollable `<nav>`. The captured value lives in
// a per-instance `useRef` (not module state or storage), so it survives the swap
// without persisting anywhere.
function useSidebarScrollPersist(): React.RefObject<HTMLElement | null> {
  const navRef = useRef<HTMLElement | null>(null);
  const savedScrollTop = useRef<number | null>(null);

  useEffect(() => {
    const save = () => {
      if (navRef.current) savedScrollTop.current = navRef.current.scrollTop;
    };
    const restore = () => {
      // The persisted island re-renders during the swap; restore after the new
      // DOM is in place. A pending value of 0 is still a real position (user
      // scrolled to the top) so we only skip when nothing was captured.
      if (navRef.current && savedScrollTop.current !== null) {
        navRef.current.scrollTop = savedScrollTop.current;
      }
    };
    document.addEventListener('astro:before-swap', save);
    document.addEventListener('astro:after-swap', restore);
    return () => {
      document.removeEventListener('astro:before-swap', save);
      document.removeEventListener('astro:after-swap', restore);
    };
  }, []);

  return navRef;
}

// ---------------------------------------------------------------------------
// Nav item type
// ---------------------------------------------------------------------------
type NavItem = {
  requiresAutopay?: boolean;
  name: string;
  labelKey?: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  badgeKind?: 'deletion-requests' | 'approvals';
  // #7900 W3: a Service Desk entry that filters /tickets to one ticket type.
  // Active only when the page hash parses to this type (see activeHref).
  ticketType?: TicketType;
  // Stable e2e/test hook for entries that share a pathname.
  testId?: string;
  /**
   * A catch-all entry: every page under its path that has no entry of its own
   * is reached through it, so it stays lit there (More settings, #6220). Any
   * other entry that is the parent of entries in its section is that section's
   * overview, lit on its own path only (#14388).
   */
  hub?: true;
  // Hidden unless the current user is a platform admin. Keeps cross-tenant
  // platform-operator nav (and its badge fetch) out of ordinary users' UI.
  platformAdminOnly?: boolean;
  // Hidden when the JWT decodes to a non-partner scope (AI for Office is an
  // MSP-admin surface). Client-side UX nicety only — same rationale as the
  // partner-branding fetch below; undecodable tokens fall through to visible
  // and the server re-checks everything.
  partnerScopeOnly?: boolean;
  // Shown only when the current partner has AI for Office enabled (runtime flag
  // from /orgs/partners/me). Undefined means not gated on the partner flag.
  requiresAiForOffice?: boolean;
  /** #5216 W01: gated on the SERVER's TOOL_SOURCES_ENABLED via /config. */
  requiresToolSources?: boolean;
  /** #5218: gated on the SERVER's FLOWS_ENABLED via /config. */
  requiresFlows?: boolean;
  /** #12310: the entry is shown to everyone but the feature is a preview. */
  previewTag?: boolean;
  /**
   * #12437: the link target while the SERVER's FLOWS_ENABLED is on (see
   * `navItemHref`); `href` stays the Flows-off target and the identity the
   * active-state and section lookups use.
   */
  hrefWhenFlows?: string;
  /** #12437: path prefixes that light this entry, in place of `href`'s path. */
  activePaths?: readonly string[];
  requiresPreAssignment?: boolean;
  /** W06 R1b (#6171): gated on the SERVER's `features.aiOperatorTasks` via /config. */
  requiresAiOperatorTasks?: boolean;
  // Hidden unless the user holds this permission (e.g. billing nav gated on
  // invoices:read). UX only — the route still enforces it server-side. While
  // the permission set is still loading, the item stays hidden. Typed as the
  // exact-pair union so a typo'd resource/action fails to compile.
  requiredPermission?: PermissionGrant;
  // Hidden unless the partner runs the named product module. Today the only
  // module is Service Management (the Breeze service desk + billing), whose
  // mode lives on `partners.service_management_mode` and reaches the client via
  // the store. `native` shows the module; `off` and `external` both hide these
  // native surfaces (external's read-only PSA list is a follow-on feature).
  //
  // NOT authorization — a product module switch. Every route behind these items
  // still enforces its own permissions server-side, and the store's default
  // (`native`) means a failed mode fetch shows the module rather than hiding
  // one the partner pays for.
  requiresModule?: 'service_management';
  // Hidden unless the user may administer partner-wide state (see navGates.ts).
  requiresPartnerWideAdmin?: boolean;
  // The holding area: full partner admins, or technicians while technician triage is on (see navGates.ts).
  requiresHoldingArea?: boolean;
  // Additional permissions the user must all hold (see navGates.ts).
  alsoRequiredPermissions?: readonly PermissionGrant[];
  // #10135: the in-section heading this item sits under (declared once in the
  // section's `headings`). Members of one heading are contiguous; the heading
  // renders only while at least one member passes its gates, so a user who can
  // see none of them never gets a label over nothing.
  heading?: NavHeadingId;
  // #10135: rendered locked (lock icon, reason as title and screen-reader text)
  // when /orgs/partners/me answers wispEnabled: false. Only the Wisp home sets it.
  lockedWhenWispOff?: boolean;
  // #10135: this link is a settings hub for the named catalogue group; it is
  // hidden while none of that group's cards would be visible (see isNavItemVisible).
  hubGroup?: SettingsGroup;
  // Feature maturity registry key: a beta key adds the Beta tag (and " (Beta)"
  // to the accessible name); a hidden key hides the entry unless previewed.
  feature?: FeatureKey;
};

// In-section group headings. A heading is a label, never a link or a page.
type NavHeadingId = 'workers';
type NavHeading = { label: string; labelKey: string };

// ---------------------------------------------------------------------------
// Top-level items (always visible, 6-8 max)
// ---------------------------------------------------------------------------
// Each item maps to the permission its backing route enforces (see the
// requirePermission calls in apps/api/src/routes/*). Gating the nav on the same
// grant keeps a permission-scoped role (e.g. "Partner Billing", which holds only
// catalog/invoices/quotes/contracts) from seeing items it has no access to.
// Dashboard is ungated — it's the always-available landing page.
export const topLevelNav: NavItem[] = [
  { name: 'Dashboard', labelKey: 'nav.dashboard', href: '/', icon: LayoutDashboard },
  // #5075 W04 — the customer record is the MSP's primary object, so it is
  // top-level rather than buried under Settings (where it used to live, and no
  // longer does: exactly one Organizations entry exists in the nav).
  { name: 'Organizations', labelKey: 'nav.organizations', href: '/organizations', icon: Building2, partnerScopeOnly: true, requiredPermission: { resource: 'organizations', action: 'read' } },
  // Unified list: agent devices + manual assets + network assets (#4622, #5228),
  // hence the label. The Recent group renders under Dashboard — see
  // `renderRecentGroup` and Sidebar.recents.test.tsx.
  { name: 'Devices & Assets', labelKey: 'nav.devices', href: '/devices', icon: Monitor, requiredPermission: { resource: 'devices', action: 'read' } },
  { name: 'Alerts', labelKey: 'nav.alerts', href: '/alerts', icon: Bell, requiredPermission: { resource: 'alerts', action: 'read' } },
  { name: 'Action approvals', labelKey: 'nav.approvals', href: '/approvals', icon: ShieldCheck, badgeKind: 'approvals' },
  { name: 'Security Response', labelKey: 'nav.incidents', href: '/incidents', icon: ShieldAlert, requiredPermission: { resource: 'alerts', action: 'read' }, feature: 'security_incidents' },
  { name: 'Remote Access', labelKey: 'nav.remoteAccess', href: '/remote', icon: Terminal, requiredPermission: { resource: 'remote', action: 'access' } },
  { name: 'Scripts', labelKey: 'nav.scripts', href: '/scripts', icon: FileCode, requiredPermission: { resource: 'scripts', action: 'read' } },
  // #12437 — one entry for Jobs and Flows (they are tabs of it, see
  // AutomationsTabStrip). It opens Flows while the server has them on, else
  // Jobs, and is lit on both sections' pages. /automations redirects here.
  { name: 'Automations', labelKey: 'nav.automations', href: '/jobs', hrefWhenFlows: '/flows', activePaths: ['/jobs', '/flows'], icon: Workflow, requiredPermission: { resource: 'automations', action: 'read' } },
  { name: 'Patches', labelKey: 'nav.patches', href: '/patches', icon: Download, requiredPermission: { resource: 'devices', action: 'read' } },
  { name: 'Vulnerabilities', labelKey: 'nav.vulnerabilities', href: '/vulnerabilities', icon: Bug, requiredPermission: { resource: 'devices', action: 'read' } },
];

// ---------------------------------------------------------------------------
// Collapsible section definitions
// ---------------------------------------------------------------------------
interface NavSection {
  id: string;
  label: string;
  labelKey?: string;
  icon: React.ComponentType<{ className?: string }>;
  items: NavItem[];
  // Section-level module gate — hides the header and every item at once, so a
  // section does not have to repeat `requiresModule` on each entry (and cannot
  // half-hide if a later item forgets it).
  requiresModule?: 'service_management';
  // Labels for the headings this section's items reference (`NavItem.heading`).
  headings?: Partial<Record<NavHeadingId, NavHeading>>;
  // Feature maturity registry key for the whole section: the Beta tag on the
  // header only. Hiding follows the items' own keys, so a section key must be
  // a beta key; put a hidden key on each item instead.
  feature?: BetaFeatureKey;
}

// Feature maturity keys for runtime-extension nav links, by extension name
// (`/extensions/<name>/…`). Unlisted extensions carry no key.
export const EXTENSION_NAV_FEATURE: Partial<Record<string, FeatureKey>> = { workspace: 'knowledge_sources' };

/** Own keys only: an extension named `constructor` must not pick up an inherited member. */
function extensionNavFeature(name: string | undefined): FeatureKey | undefined {
  return name !== undefined && Object.prototype.hasOwnProperty.call(EXTENSION_NAV_FEATURE, name)
    ? EXTENSION_NAV_FEATURE[name]
    : undefined;
}

// Exported for structural nav tests (see Sidebar.nav.test.tsx).
export const navSections: NavSection[] = [
  {
    id: 'ai',
    label: 'AI',
    labelKey: 'nav.sectionAi',
    icon: BrainCircuit,
    // AI surface cohesion W04 (#10135, spec §5): the section reads as the
    // sentence "Operators run Breeze. The workers do the work. Wisp runs your
    // day." Settings-like AI pages (usage, script authoring, tool sources) live
    // under Settings → AI (/settings/ai); fix memory and fleet design are
    // reports reached from the agents that write them (Agents, Runs).
    headings: {
      workers: { label: 'Workers', labelKey: 'nav.workersHeading' },
    },
    items: [
      // Wisp W08 (#9921): the Wisp home. #6498: Wisp and the chat drive the
      // own-session /ai/* routes, every one of which requires ai_sessions:use
      // (#6396). Without this gate a role holding only devices:read saw the full
      // chat page and a bare "Permission denied" on send.
      // #10200: partner tokens only — grants are partner-staff only, so for
      // anyone else /wisp just forwards to /ai/chat.
      { name: 'Wisp', labelKey: 'nav.wisp', href: '/wisp', icon: Sparkles, lockedWhenWispOff: true, partnerScopeOnly: true, requiredPermission: { resource: 'ai_sessions', action: 'use' }, feature: 'wisp' },
      // The full-page multi-tab chat (formerly "AI Assistant" at /workspace,
      // then /wisp/chat — both redirect here, AI surface cohesion W05 #10136).
      { name: 'Breeze AI', labelKey: 'nav.breezeAi', href: '/ai/chat', icon: MessageSquare, requiredPermission: { resource: 'ai_sessions', action: 'use' } },
      { name: 'Agents', labelKey: 'nav.agents', href: '/settings/ai-agents', icon: Bot, heading: 'workers', requiredPermission: { resource: 'ai_agents', action: 'read' } },
      // Execution-trace runs list/detail (Wave 6 PR 1, #3828) — file-routed under
      // /ai-agents/runs (not /settings/*) since a run is fleet activity, not
      // agent configuration.
      { name: 'Runs', labelKey: 'nav.runs', href: '/ai-agents/runs', icon: History, heading: 'workers', requiredPermission: { resource: 'ai_agents', action: 'read' } },
      // Operator Recipe Library W06 R1b (#6171): AI tasks + the recipe library.
      // Same server flag as the "Delegate" action that starts one.
      { name: 'AI Tasks', labelKey: 'nav.aiTasks', href: '/operator', icon: ListChecks, heading: 'workers', requiresAiOperatorTasks: true, requiredPermission: { resource: 'ai_agents', action: 'read' } },
      // Cross-device patterns the workers found (formerly "Fleet Orchestration").
      { name: 'Findings', labelKey: 'nav.findings', href: '/fleet', icon: Sparkles, heading: 'workers', requiredPermission: { resource: 'ai_agents', action: 'read' } },
      // Fleet value accounting (Phase 2 wave P2-6, #4193) — the estimated
      // time-saved report over the same runs, so it sits beside them.
      { name: 'Impact', labelKey: 'nav.impact', href: '/ai-agents/impact', icon: TrendingUp, heading: 'workers', requiredPermission: { resource: 'ai_agents', action: 'read' } },
      // A door for other people (end users in Office), not a worker.
      { name: 'Breeze AI for Office', labelKey: 'nav.aiForOffice', href: '/ai-for-office', icon: FileSpreadsheet, partnerScopeOnly: true, requiresAiForOffice: true, feature: 'ai_for_office' },
      // Governance of the AI's own actions (tool tiers, guardrails, approvals history); un-headed so it sits after the Workers group.
      { name: 'AI governance', labelKey: 'nav.aiRisk', href: '/ai-risk', icon: BrainCircuit, requiredPermission: { resource: 'devices', action: 'read' } },
    ],
  },
  {
    id: 'fleet-management',
    label: 'Fleet Management',
    labelKey: 'nav.sectionFleetManagement',
    icon: Layers,
    // Everything here reads/writes device state, gated on devices:read server-side.
    items: [
      { name: 'Device Groups', labelKey: 'nav.deviceGroups', href: '/devices/groups', icon: LayoutGrid, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Sites', labelKey: 'nav.sites', href: '/settings/sites', icon: MapPin, testId: 'nav-sites', requiredPermission: { resource: 'sites', action: 'read' } },
      // Parked devices waiting for assignment — full partner admins only; the
      // pre-assignment routes also require devices:write and organizations:write.
      { name: 'Unassigned Devices', labelKey: 'nav.unassignedDevices', href: '/devices/unassigned', icon: Inbox, partnerScopeOnly: true, requiresPreAssignment: true, requiresHoldingArea: true, requiredPermission: { resource: 'devices', action: 'write' } },
      { name: 'Config Policies', labelKey: 'nav.configPolicies', href: '/configuration-policies', icon: Layers, requiredPermission: { resource: 'devices', action: 'read' } },
      // Three distinct pages: /software is the catalog (Catalog + Deployments),
      // /software-inventory and /software-policies mount SoftwarePage (#7123).
      { name: 'Software', labelKey: 'nav.software', href: '/software', icon: Package, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Software Inventory', labelKey: 'nav.softwareInventory', href: '/software-inventory', icon: ClipboardList, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Software Policies', labelKey: 'nav.softwarePolicies', href: '/software-policies', icon: ShieldCheck, requiredPermission: { resource: 'devices', action: 'read' } },
      // The Network page: assets, SNMP templates and check results;
      // checks are authored under Alerts → Monitors (W05e).
      { name: 'Network', labelKey: 'nav.networkMonitor', href: '/monitoring', icon: Activity, requiredPermission: { resource: 'devices', action: 'read' } },
      // Printer supplies and page counts across the fleet (#13018).
      { name: 'Printers', labelKey: 'nav.printers', href: '/monitoring/printers', icon: Printer, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Network Discovery', labelKey: 'nav.networkDiscovery', href: '/discovery', icon: Network, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'OneDrive', labelKey: 'nav.oneDrive', href: '/onedrive', icon: Cloud, requiredPermission: { resource: 'devices', action: 'read' } },
      // Messages sent to people at their devices and their delivery history (#8742).
      { name: 'Messages', labelKey: 'nav.endpointMessages', href: '/endpoint-messages', icon: MessageSquare, requiredPermission: { resource: 'endpoint_messages', action: 'read' }, feature: 'endpoint_messages' },
    ],
  },
  {
    id: 'security',
    label: 'Security',
    labelKey: 'nav.sectionSecurity',
    icon: ShieldCheck,
    // The security suite is built on device posture/scan data (devices:read).
    // A billing-only role has no devices:read grant, so the whole section hides.
    items: [
      { name: 'Overview', labelKey: 'nav.securityOverview', href: '/security', icon: ShieldCheck, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'IOC Scans', labelKey: 'nav.securityScans', href: '/security/scans', icon: ScanSearch, requiredPermission: { resource: 'devices', action: 'read' } },
      // YARA rule sets used by IOC scans (#6267).
      { name: 'Detection Rules', labelKey: 'nav.securityDetectionRules', href: '/security/detection-rules', icon: FileCode, requiredPermission: { resource: 'devices', action: 'read' } },
      ...(ENABLE_EDR_INTEGRATIONS
        ? [{ name: 'EDR', labelKey: 'nav.edr', href: '/security/edr', icon: ShieldAlert, requiredPermission: { resource: 'devices', action: 'read' }, feature: 'edr_framework' } satisfies NavItem]
        : []),
      { name: 'DNS Security', labelKey: 'nav.dnsSecurity', href: '/dns-security', icon: Network, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'PAM', labelKey: 'nav.pam', href: '/pam', icon: KeyRound, requiredPermission: { resource: 'devices', action: 'read' }, feature: 'pam' },
      { name: 'User Risk', labelKey: 'nav.userRisk', href: '/security/user-risk', icon: UserCheck, requiredPermission: { resource: 'devices', action: 'read' }, feature: 'user_risk' },
      { name: 'Sensitive Data', labelKey: 'nav.sensitiveData', href: '/sensitive-data', icon: ScanSearch, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Peripherals', labelKey: 'nav.peripherals', href: '/peripherals', icon: Usb, requiredPermission: { resource: 'devices', action: 'read' }, feature: 'peripheral_control' },
      { name: 'CIS Benchmarks', labelKey: 'nav.cisBenchmarks', href: '/cis-hardening', icon: ClipboardCheck, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Compliance Baselines', labelKey: 'nav.complianceBaselines', href: '/audit-baselines', icon: ListChecks, requiredPermission: { resource: 'devices', action: 'read' } },
    ],
  },
  {
    id: 'backup',
    label: 'Backup',
    labelKey: 'nav.sectionBackup',
    icon: HardDrive,
    // Backup/recovery surfaces are gated on the backup:read grant.
    items: [
      { name: 'Device Backup', labelKey: 'nav.deviceBackup', href: '/backup', icon: HardDrive, requiredPermission: { resource: 'backup', action: 'read' } },
      { name: 'Cloud Backup', labelKey: 'nav.cloudBackup', href: '/c2c', icon: Cloud, requiredPermission: { resource: 'backup', action: 'read' }, feature: 'c2c_backup' },
      { name: 'Disaster Recovery', labelKey: 'nav.disasterRecovery', href: '/dr', icon: ShieldEllipsis, requiredPermission: { resource: 'backup', action: 'read' }, feature: 'dr_plans' },
    ],
  },
  {
    // #5075 W04 — the service desk gets its own section instead of a top-level
    // Tickets link plus a Timesheets entry stranded under Billing: the two are
    // one workflow (log time against a ticket), and grouping them lets a single
    // module gate withdraw both.
    id: 'service-desk',
    label: 'Service Desk',
    labelKey: 'nav.sectionServiceDesk',
    icon: Ticket,
    requiresModule: 'service_management',
    items: [
      { name: 'Tickets', labelKey: 'nav.tickets', href: '/tickets', icon: Ticket, testId: 'nav-tickets-all', requiredPermission: { resource: 'tickets', action: 'read' } },
      // #7900 W3: one entry per ticket type, in ITIL order. Same page, filtered
      // through the short form of the link, which the page turns into its filter.
      { name: 'Incidents', labelKey: 'nav.ticketsIncidents', href: '/tickets#type=incident', icon: Ticket, ticketType: 'incident', testId: 'nav-tickets-incident', requiredPermission: { resource: 'tickets', action: 'read' } },
      { name: 'Service Requests', labelKey: 'nav.ticketsServiceRequests', href: '/tickets#type=service_request', icon: Ticket, ticketType: 'service_request', testId: 'nav-tickets-service_request', requiredPermission: { resource: 'tickets', action: 'read' } },
      { name: 'Problems', labelKey: 'nav.ticketsProblems', href: '/tickets#type=problem', icon: Ticket, ticketType: 'problem', testId: 'nav-tickets-problem', requiredPermission: { resource: 'tickets', action: 'read' } },
      { name: 'Change Requests', labelKey: 'nav.ticketsChanges', href: '/tickets#type=change', icon: Ticket, ticketType: 'change', testId: 'nav-tickets-change', requiredPermission: { resource: 'tickets', action: 'read' } },
      { name: 'Timesheets', labelKey: 'nav.timesheets', href: '/timesheet', icon: Clock, requiredPermission: { resource: 'time_entries', action: 'read' } },
    ],
  },
  {
    id: 'billing',
    label: 'Billing',
    labelKey: 'nav.sectionBilling',
    icon: Receipt,
    // Customer billing is the other half of the Service Management module: with
    // the module off, Breeze is RMM only and quotes/invoices/contracts have no
    // system of record here. (Partner Settings → Billing, the MSP's OWN
    // subscription, stays visible — it is not part of the module.)
    requiresModule: 'service_management',
    items: [
      { name: 'Quotes', labelKey: 'nav.quotes', href: '/billing/quotes', icon: FileText, partnerScopeOnly: true, requiredPermission: { resource: 'quotes', action: 'read' } },
      { name: 'Autopay', labelKey: 'nav.autopay', href: '/billing/autopay', icon: CreditCard,
        partnerScopeOnly: true, requiresAutopay: true, requiredPermission: { resource: 'billing', action: 'manage' } },
      { name: 'Invoices', labelKey: 'nav.invoices', href: '/billing/invoices', icon: Receipt, partnerScopeOnly: true, requiredPermission: { resource: 'invoices', action: 'read' } },
      { name: 'Contracts', labelKey: 'nav.contracts', href: '/contracts', icon: FileSignature, partnerScopeOnly: true, requiredPermission: { resource: 'contracts', action: 'read' } },
      // ScrollText, not FileText: Quotes three rows up already uses FileText, and
      // two identical icons in one section is the confusion this wave removes.
      { name: 'Agreements', labelKey: 'nav.agreements', href: '/agreements/templates', icon: ScrollText, partnerScopeOnly: true, requiredPermission: { resource: 'agreements', action: 'read' } },
      { name: 'Product Catalog', labelKey: 'nav.productCatalog', href: '/settings/catalog', icon: Tags, partnerScopeOnly: true, requiredPermission: { resource: 'catalog', action: 'read' } },
      { name: 'Deliverable Templates', labelKey: 'nav.deliverableTemplates', href: '/settings/deliverable-templates', icon: LayoutTemplate, partnerScopeOnly: true, requiredPermission: { resource: 'contracts', action: 'read' } },
    ],
  },
  {
    id: 'reporting',
    label: 'Reporting',
    labelKey: 'nav.sectionReporting',
    icon: BarChart3,
    items: [
      { name: 'Reports', labelKey: 'nav.reports', href: '/reports', icon: FileText, requiredPermission: { resource: 'reports', action: 'read' } },
      { name: 'Analytics', labelKey: 'nav.analytics', href: '/analytics', icon: BarChart3, requiredPermission: { resource: 'reports', action: 'read' }, feature: 'analytics' },
      // Fleet migration/decommission posture report (#3244) — backed by
      // GET /devices/management-posture/summary, which enforces devices:read.
      { name: 'Fleet Posture', labelKey: 'nav.fleetPosture', href: '/devices/posture', icon: Radar, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Time Sync', labelKey: 'nav.timeSync', href: '/devices/time', icon: Radar, requiredPermission: { resource: 'devices', action: 'read' } },
      { name: 'Audit Trail', labelKey: 'nav.auditTrail', href: '/audit', icon: FileText, requiredPermission: { resource: 'audit', action: 'read' } },
      { name: 'Event Logs', labelKey: 'nav.eventLogs', href: '/logs', icon: ScrollText, requiredPermission: { resource: 'audit', action: 'read' } },
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    labelKey: 'nav.sectionSettings',
    icon: Building,
    items: [
      // Daily-use subset of the settings catalogue (lib/settingsCatalog.ts —
      // gates are defined once there). Everything else lives on /settings, which
      // is reached through the "More settings" entry below (#6220).
      // A `sidebarOnly` entry is a group hub (Settings → AI, #10135); it carries
      // its group so visibility can require a card in that group.
      ...sidebarSettingsEntries().map((entry) => (entry.sidebarOnly ? { ...entry, hubGroup: entry.group } : entry)),
      { name: 'More settings', labelKey: 'nav.moreSettings', href: '/settings', icon: Settings, hub: true },
    ],
  },
  {
    // Platform-admin-only surfaces. Every item is platformAdminOnly, so the
    // whole section (header included) hides for everyone else.
    id: 'administration',
    label: 'Administration',
    labelKey: 'nav.sectionAdministration',
    icon: ShieldEllipsis,
    items: [
      { name: 'Deletion Requests', labelKey: 'nav.deletionRequests', href: '/admin/account-deletion-requests', icon: UserX, badgeKind: 'deletion-requests', platformAdminOnly: true },
      { name: 'Quarantined Devices', labelKey: 'nav.quarantinedDevices', href: '/admin/quarantined', icon: Ban, platformAdminOnly: true },
      { name: 'Third-Party Catalog', labelKey: 'nav.thirdPartyCatalog', href: '/admin/third-party-catalog', icon: Boxes, platformAdminOnly: true },
      { name: 'LLM Provider Catalog', labelKey: 'nav.llmProviderCatalog', href: '/admin/llm-provider-catalog', icon: Cpu, platformAdminOnly: true },
      { name: 'AI Models', labelKey: 'nav.aiModels', href: '/admin/ai-models', icon: Sparkles, platformAdminOnly: true },
      { name: 'Connected Apps', labelKey: 'nav.connectedAppsAdmin', href: '/admin/connected-apps', icon: Plug, platformAdminOnly: true },
      // #4208 — the platform-wide AI emergency stop's first UI. The
      // write surface (routes/admin/aiKillState.ts) shipped in #3828/PR #4168
      // with no console because production had zero platform admins; this
      // adds the console path once one exists. The SQL fallback documented in
      // docs/deploy/ai-kill-switch.md still works and remains the runbook.
      { name: 'AI Kill Switch', labelKey: 'nav.aiKillSwitch', href: '/admin/ai-kill-switch', icon: Power, platformAdminOnly: true },
      { name: 'Wisp', labelKey: 'nav.wisp', href: '/admin/wisp', icon: Sparkles, platformAdminOnly: true, feature: 'wisp' },
      // System page (spec 2026-09-23-system-connections-page-design.md, D7):
      // deployment-wide Connections status plus the #6605 Deprecations report
      // as tabs. Replaces the standalone Deprecations entry; its old settings
      // URL now 301-redirects to the Deprecations tab.
      { name: 'System', labelKey: 'nav.system', href: '/admin/system', icon: ServerCog, platformAdminOnly: true },
      // D4 (v0.116.0 sweep): the page existed (routes/admin/monitorConversion.ts,
      // platform-admin-gated) with no nav entry to reach it.
      { name: 'Monitor Conversion', labelKey: 'nav.monitorConversion', href: '/admin/monitor-conversion', icon: ArrowRightLeft, platformAdminOnly: true },
      // #13604: switch a preview feature on for one partner.
      { name: 'Preview Features', labelKey: 'nav.previewFeatures', href: '/admin/preview-features', icon: FlaskConical, platformAdminOnly: true },
      // #14129: platform review of instance patch advisories (candidates, activate, withdraw).
      { name: 'Patch Advisories', labelKey: 'nav.patchAdvisories', href: '/admin/patch-advisories', icon: ShieldAlert, platformAdminOnly: true },
    ],
  },
];

// Deliberately NOT part of `navSections`: that array is a static module-level
// const (asserted structurally by Sidebar.nav.test.tsx — exact core section
// order/i18n parity), but the runtime-extension "Extensions" section depends
// on an async registry fetch (`useExtensionNavigation`) that can only run
// inside the component. It is built and appended to the render output below
// (see `extensionsSection`), always AFTER the static sections, so a registry
// failure or an empty enabled-navigation list hides only this addition —
// every core section/test stays untouched. `sectionForHref`/`activeHref`
// below are extended to include it so the active-page highlight and
// auto-expand behavior work for extension pages too.

// ---------------------------------------------------------------------------
// Helpers: localStorage for sidebar mode & section collapse state
// ---------------------------------------------------------------------------
function readSavedMode(): SidebarMode {
  if (typeof window === 'undefined') return 'open';
  try {
    const saved = localStorage.getItem('sidebar-mode') as SidebarMode;
    if (saved && ['open', 'hover', 'collapsed'].includes(saved)) return saved;
  } catch { /* Storage unavailable */ }
  return 'open';
}

function readExpandedSections(): Record<string, boolean> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem('sidebar-sections');
    if (raw) return JSON.parse(raw);
  } catch { /* Storage unavailable */ }
  return {};
}

function saveExpandedSections(state: Record<string, boolean>) {
  try { localStorage.setItem('sidebar-sections', JSON.stringify(state)); } catch { /* Storage unavailable */ }
}

// Whether the top-level Recent group is expanded. Default open; a user who
// wants a fully static nav collapses it once and it stays collapsed. Safe to
// read in a useState initializer: the group only renders after mount, so the
// flag cannot cause a hydration mismatch. The old 'sidebar-recent-devices'
// preference is deliberately not migrated.
export const RECENT_EXPANDED_KEY = 'sidebar-recent';
const TICKETS_PATH = '/tickets';

function readRecentExpanded(): boolean {
  try {
    return localStorage.getItem(RECENT_EXPANDED_KEY) !== 'false';
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Collect all nav items for active-href matching
// ---------------------------------------------------------------------------
const allNavItems: NavItem[] = [
  ...topLevelNav,
  ...navSections.flatMap((s) => s.items),
];

// Path aliases (highlight a different nav item for certain paths)
const pathAliases: Record<string, string> = {
  // The Agreements nav item points at the Templates tab; the Signed tab is a
  // sibling route, not a child, so prefix matching would leave the item
  // unhighlighted there.
  '/agreements/signed': '/agreements/templates',
  // #10135: fix memory and fleet design are reports reached from the agents
  // that write them, so the roster entry stays lit (and the AI section open).
  '/ai-agents/fix-memory': '/settings/ai-agents',
  '/ai-agents/fleet-design': '/settings/ai-agents',
  // #10135: the AI settings screens are cards on the Settings → AI hub, so the
  // hub's sidebar link stays lit on them (and on their detail pages).
  '/settings/ai-usage': '/settings/ai',
  '/settings/ai-script-authoring': '/settings/ai',
  '/settings/tool-sources': '/settings/ai',
  '/settings/wisp-memory': '/settings/ai',
};

// Exact alias first, then the alias of the nearest aliased ancestor path
// (`/settings/tool-sources/<id>` → the tool-sources alias).
function resolvePathAlias(path: string): string {
  if (pathAliases[path]) return pathAliases[path];
  for (const [from, to] of Object.entries(pathAliases)) {
    if (path.startsWith(`${from}/`)) return to;
  }
  return path;
}

// Splits a section's items into consecutive runs that share a heading (or have
// none), in order, so the renderer can label each headed run.
function groupByHeading(items: NavItem[]): Array<{ heading?: NavHeadingId; items: NavItem[] }> {
  const runs: Array<{ heading?: NavHeadingId; items: NavItem[] }> = [];
  for (const item of items) {
    const last = runs[runs.length - 1];
    if (last && last.heading === item.heading) last.items.push(item);
    else runs.push({ heading: item.heading, items: [item] });
  }
  return runs;
}

// Determine which section a given href belongs to (for auto-expand)
/**
 * Each section's overview entry, by its path: an entry, not a `hub`, whose path
 * is the parent of another entry's path in the same section (Security →
 * Overview at `/security`, beside `/security/scans`). It is lit on its own path
 * only, so a page under it with no entry of its own (`/security/encryption`)
 * lights no entry; `sectionForPath` still opens its section (#14388). Any other
 * entry keeps matching its child paths (a device record lights Devices).
 */
const hrefPath = (href: string): string => href.split('#')[0]!;
export const sectionOverviewPaths: ReadonlyMap<string, string> = new Map(
  navSections.flatMap((section) => {
    const paths = section.items.map((item) => hrefPath(item.href));
    return section.items
      .filter((item) => !item.hub)
      .map((item) => hrefPath(item.href))
      .filter((path) => path !== '/' && paths.some((other) => other.startsWith(`${path}/`)))
      .map((path) => [path, section.id] as const);
  }),
);

/** The section whose overview entry is the nearest parent of `path`, when no entry matches it. */
function sectionForPath(path: string): string | null {
  let best: string | null = null;
  let bestLen = -1;
  for (const [overview, sectionId] of sectionOverviewPaths) {
    if (path.startsWith(`${overview}/`) && overview.length > bestLen) {
      best = sectionId;
      bestLen = overview.length;
    }
  }
  return best;
}

function sectionForHref(href: string): string | null {
  for (const section of navSections) {
    for (const item of section.items) {
      if (item.href === href) return section.id;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Badge counts. Returns undefined while loading or disabled. The deletion
// request count is only fetched when `enabled` (= platform admin) — the endpoint
// requires platform-admin access, so firing it for ordinary users 403s on
// every page load and spams the console.
// ---------------------------------------------------------------------------
function useDeletionRequestsBadge(enabled: boolean): number | undefined {
  const [count, setCount] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetchWithAuth('/admin/account-deletion-requests/pending-count')
      .then(async (r) => {
        if (cancelled) return;
        if (!r.ok) {
          // Only platform admins reach here now, so a failure is a genuine
          // error, not the old expected 403 — degrade to no badge but leave a
          // trace.
          console.warn('[sidebar] deletion-requests badge fetch failed', r.status);
          return;
        }
        const data = (await r.json().catch(() => ({}))) as { count?: number };
        if (!cancelled) setCount(typeof data.count === 'number' ? data.count : 0);
      })
      .catch(() => { /* network error — leave badge hidden */ });
    return () => { cancelled = true; };
  }, [enabled]);
  return count;
}

// Warn once per session when the approvals badge fetch fails. The badge only
// hides itself on failure, so without a trace the failure is invisible — but
// the 30s poll means warning every time would spam the console.
let approvalsBadgeFailureWarned = false;
function warnApprovalsBadgeFailureOnce(detail: unknown): void {
  if (approvalsBadgeFailureWarned) return;
  approvalsBadgeFailureWarned = true;
  console.warn('[sidebar] pending-approvals badge fetch failed', detail);
}

function usePendingApprovalsBadge(): number | undefined {
  const [count, setCount] = useState<number | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetchWithAuth('/approvals/pending/count');
        if (!response.ok) return;
        let data: unknown;
        try {
          data = await response.json();
        } catch (err) {
          // Malformed body: keep the previously shown count. Coercing a parse
          // failure to 0 would affirmatively claim "nothing pending".
          warnApprovalsBadgeFailureOnce(err);
          return;
        }
        const nextCount = (data as { count?: unknown } | null | undefined)?.count;
        if (!cancelled) setCount(typeof nextCount === 'number' ? nextCount : 0);
      } catch (err) {
        // The inbox remains reachable; a badge fetch failure only hides its count.
        warnApprovalsBadgeFailureOnce(err);
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);
  return count;
}

export default function Sidebar({ currentPath: initialPath = '/' }: SidebarProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<SidebarMode>(readSavedMode);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [hovered, setHovered] = useState(false);
  const recentDevices = useRecentsStore((s) => s.devices);
  const recentPages = useRecentsStore((s) => s.pages);
  const [recentExpanded, setRecentExpanded] = useState<boolean>(readRecentExpanded);
  const toggleRecent = useCallback(() => {
    setRecentExpanded((prev) => {
      const next = !prev;
      try { localStorage.setItem(RECENT_EXPANDED_KEY, String(next)); } catch { /* Storage unavailable */ }
      return next;
    });
  }, []);
  const currentPath = useCurrentPath(initialPath);
  const currentHash = useCurrentHash();
  const navScrollRef = useSidebarScrollPersist();
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  const storedPermissions = useAuthStore((s) => s.user?.permissions);
  const storedCanManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  // Reactive trigger only: access tokens are never persisted, so the scope is
  // unknown on a cold load and becomes known when the refresh lands.
  const accessToken = useAuthStore((s) => s.tokens?.accessToken ?? null);
  // #7498: the server render has no localStorage and no token, but the client's
  // persisted auth store (`user.permissions`) is available synchronously during
  // hydration. Reading it on the first client render makes the nav differ from
  // the server HTML (hydration error). Until mounted, use the same inputs the
  // server had; real values apply on the next commit.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => { setHydrated(true); }, []);
  const permissions = hydrated ? storedPermissions : undefined;
  const canManagePartnerWide = hydrated ? storedCanManagePartnerWide : undefined;
  // accessToken is the cache key for the decode (getJwtClaims reads the store, not React state).
  const jwtScope = useMemo(() => (hydrated ? getJwtClaims().scope : null), [hydrated, accessToken]);

  // Runtime-extension navigation (see the comment above `navSections`).
  // `useExtensionNavigation` never throws — an empty list here (registry
  // failure, no enabled extension contributes navigation, or none enabled at
  // all) simply omits the whole section below.
  const extensionNavLinks = useExtensionNavigation();
  const extensionsSection: NavSection | null =
    extensionNavLinks.length > 0
      ? {
          id: 'extensions',
          label: 'Extensions',
          labelKey: 'nav.sectionExtensions',
          icon: Puzzle,
          feature: 'extensions',
          items: extensionNavLinks.map((link) => ({
            name: link.name,
            href: link.href,
            icon: Puzzle,
            feature: extensionNavFeature(link.href.split('/')[2]),
          })),
        }
      : null;

  // --- Responsive breakpoints -----------------------------------------------
  // Track whether viewport is below lg (1024px) or md (768px) to override mode
  const [isTablet, setIsTablet] = useState(false);  // < 1024px
  const [isMobile, setIsMobile] = useState(false);   // < 768px
  const { isMobileMenuOpen, closeMobileMenu } = useUiStore();
  // Tablet only: the labelled sidebar shown over the rail until dismissed.
  // Never persisted — the saved mode is the desktop preference.
  const [peek, setPeek] = useState(false);
  const asideRef = useRef<HTMLElement>(null);

  const [brandName, setBrandName] = useState<string | null>(null);
  const [brandLogoUrl, setBrandLogoUrl] = useState<string | null>(null);
  const [aiForOfficeEnabled, setAiForOfficeEnabled] = useState(false);
  // #10135: 'unknown' until /orgs/partners/me answers (or for a non-partner
  // token, which never asks). Only a real 'off' answer locks the Wisp entry, so
  // a hosted page never flashes "not available" while the read is in flight.
  const [wispServer, setWispServer] = useState<'unknown' | 'on' | 'off'>('unknown');
  const wispEnabled = wispServer === 'on';
  // #5216 W01 — the server kill switch, read from /config through the shared
  // features store (the same one registration/aiOperatorTasks use).
  const autopayEnabled = useAutopayEnabled();
  const { enabled: toolSourcesEnabled } = useToolSourcesGate();
  const { enabled: flowsEnabled } = useFlowsGate();
  const { enabled: preAssignmentEnabled } = usePreAssignmentGate();
  // #8318 §9: a technician sees the holding area only while the partner's
  // technician triage is on, which only GET /pre-assignment/access knows.
  const holdingAreaTriage = useHoldingAreaTriage(
    preAssignmentEnabled
      && jwtScope === 'partner'
      && canManagePartnerWide === false
      && hasPermission(permissions, 'devices', 'write'),
  );
  const { enabled: aiOperatorTasksEnabled } = useAiOperatorTasksGate();
  // Hidden features the server previews (/config, loaded by the gates above).
  const previewFeatures = usePreviewFeatures();
  // #5075 W04 — persisted, so the first paint after a reload already has the
  // right sections; the /orgs/partners/me effect below refreshes it.
  const serviceManagementMode = useOrgStore((state) => state.serviceManagementMode);

  const [apiVersion, setApiVersion] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchWithAuth('/system/version')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data: { version: string; latest: string | null }) => {
        if (cancelled) return;
        setApiVersion(data.version);
        setLatestVersion(data.latest);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn('[Sidebar] Failed to fetch API version:', err);
        setApiVersion('unavailable');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Fetch partner branding for the top-left header. Skipped when the JWT identifies
  // a non-partner scope; falls through to the server (which will 403) when the scope
  // cannot be decoded.
  useEffect(() => {
    // Partner-only endpoint. Wait until the scope is actually known (#7498): an
    // org-scoped user would otherwise fire it before the token lands and take a
    // 403 on every page. Gate the request, don't swallow the 403.
    if (jwtScope !== 'partner') return;

    let cancelled = false;
    // Shared with the other islands reading partners/me at load (#9172).
    getPartnersMe()
      .then((r) => {
        if (!r.ok) {
          if (r.status !== 403 && r.status !== 404) {
            console.warn('[Sidebar] Partner branding fetch returned unexpected status', r.status);
          }
          return null;
        }
        return r.data as {
          name?: string;
          aiForOfficeEnabled?: boolean;
          wispEnabled?: boolean;
          serviceManagementMode?: ServiceManagementMode;
          settings?: { branding?: { logoUrl?: string } };
        };
      })
      .then((data) => {
        if (cancelled || !data) return;
        setBrandName(data.name ?? null);
        setBrandLogoUrl(data.settings?.branding?.logoUrl ?? null);
        setAiForOfficeEnabled(data.aiForOfficeEnabled === true);
        setWispServer(data.wispEnabled === true ? 'on' : 'off');
        // Fail OPEN on anything unexpected: an older API that does not send the
        // field, or a value this build does not know, falls back to `native`
        // rather than withdrawing a module the partner is paying for. A failed
        // request skips this branch entirely and leaves the persisted value in
        // place — see the .catch below.
        useOrgStore.getState().setServiceManagementMode(
          SERVICE_MANAGEMENT_MODES.includes(data.serviceManagementMode as ServiceManagementMode)
            ? (data.serviceManagementMode as ServiceManagementMode)
            : 'native',
        );
      })
      .catch((err) => {
        console.warn('[Sidebar] Failed to fetch partner branding:', err);
      });
    return () => { cancelled = true; };
  }, [jwtScope]);

  useEffect(() => {
    const mqTablet = window.matchMedia('(max-width: 1023px)');
    const mqMobile = window.matchMedia('(max-width: 767px)');

    const handleTablet = (e: MediaQueryListEvent | MediaQueryList) => setIsTablet(e.matches);
    const handleMobile = (e: MediaQueryListEvent | MediaQueryList) => setIsMobile(e.matches);

    // Set initial values
    handleTablet(mqTablet);
    handleMobile(mqMobile);

    mqTablet.addEventListener('change', handleTablet);
    mqMobile.addEventListener('change', handleMobile);

    return () => {
      mqTablet.removeEventListener('change', handleTablet);
      mqMobile.removeEventListener('change', handleMobile);
    };
  }, []);

  // Close mobile menu on navigation (Astro View Transitions)
  useEffect(() => {
    const handleNav = () => closeMobileMenu();
    document.addEventListener('astro:after-swap', handleNav);
    return () => document.removeEventListener('astro:after-swap', handleNav);
  }, [closeMobileMenu]);

  // The drawer exists only below 768px. Close it when the viewport grows past
  // that (rotation, window resize) so it does not reappear unasked on the way
  // back, and the menu button never reports an open drawer nobody can see.
  useEffect(() => {
    if (!isMobile && isMobileMenuOpen) closeMobileMenu();
  }, [isMobile, isMobileMenuOpen, closeMobileMenu]);

  // Mobile drawer is a modal dialog: focus moves in on open (the current page's
  // link, else the first stop) and returns on close to whatever opened it —
  // the header's menu button, which a tap on iOS never focuses, so it is also
  // the fallback.
  const mobileDrawerOpen = isMobile && isMobileMenuOpen;
  const mobileDrawerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const opener = document.activeElement;
    const raf = requestAnimationFrame(() => {
      const panel = mobileDrawerRef.current;
      if (!panel) return;
      const stops = tabbableNodes(panel);
      const current = panel.querySelector<HTMLElement>('nav a[aria-current="page"]');
      (current && stops.includes(current) ? current : stops[0] ?? panel).focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      const target =
        opener instanceof HTMLElement && opener !== document.body && opener.isConnected
          ? opener
          : document.querySelector<HTMLElement>('[data-testid="mobile-menu-toggle"]');
      target?.focus();
    };
  }, [mobileDrawerOpen]);

  const handleMobileDrawerKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      closeMobileMenu();
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = tabbableNodes(event.currentTarget);
    if (stops.length === 0) return;
    const first = stops[0]!;
    const last = stops[stops.length - 1]!;
    const active = document.activeElement;
    if (active === event.currentTarget) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // Compute the effective mode. Mobile renders only the drawer. Tablet ignores
  // the saved desktop mode: the rail stays narrow (a 256px sidebar would eat a
  // quarter of the viewport) and the toggle peeks the labelled sidebar over it.
  const isTabletRail = isTablet && !isMobile;
  const tabletPeek = isTabletRail && peek;
  const effectiveMode: SidebarMode = isMobile ? 'collapsed' : isTablet ? (tabletPeek ? 'hover' : 'collapsed') : mode;
  // Hover mode and the tablet rail float the sidebar over a fixed 64px spacer.
  const overlayShell = effectiveMode === 'hover' || isTabletRail;

  // --- Derived state -------------------------------------------------------
  const showLabels = effectiveMode === 'open' || (effectiveMode === 'hover' && (hovered || tabletPeek));

  // `hovered` only means something in hover mode. Leaving hover mode while the
  // pointer is over the sidebar (the `[` shortcut, the toggle) never fires a
  // mouseleave, so clear it — otherwise the next switch back to hover mode
  // opens expanded with the pointer elsewhere.
  useEffect(() => {
    if (effectiveMode !== 'hover') setHovered(false);
  }, [effectiveMode]);

  useEffect(() => {
    if (!isTabletRail) setPeek(false);
  }, [isTabletRail]);

  // The peek closes on Escape, a click outside the sidebar, or navigation.
  useEffect(() => {
    if (!tabletPeek) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPeek(false);
    };
    const onMouseDown = (event: MouseEvent) => {
      if (!asideRef.current?.contains(event.target as Node)) setPeek(false);
    };
    const onNavigate = () => setPeek(false);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('astro:after-swap', onNavigate);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('astro:after-swap', onNavigate);
    };
  }, [tabletPeek]);

  // Find the best matching active href. Includes the runtime-extension items
  // (not part of the static `allNavItems`) so an extension's own page/nav
  // link highlights correctly while it's active.
  const resolvedPath = resolvePathAlias(currentPath);
  const recentEntries = useMemo(
    () => selectRecentEntries({ devices: recentDevices, pages: recentPages }, resolvedPath),
    [recentDevices, recentPages, resolvedPath],
  );
  const activeHref = useMemo(() => {
    let best: string | null = null;
    let bestLen = -1;
    // Typed ticket entries share `/tickets` with plain Tickets: match on the
    // parsed hash type (never the href string — the hash also carries the
    // selection and sort), so exactly one of them is active.
    const hashType = ticketTypeFromHash(currentHash);
    const candidates = extensionsSection ? [...allNavItems, ...extensionsSection.items] : allNavItems;
    for (const item of candidates) {
      const itemPath = hrefPath(item.href);
      let matches: boolean;
      if (item.activePaths) {
        matches = item.activePaths.some((p) => resolvedPath === p || resolvedPath.startsWith(p + '/'));
      } else if (item.ticketType) {
        matches = resolvedPath === itemPath && hashType === item.ticketType;
      } else if (itemPath === TICKETS_PATH) {
        matches = resolvedPath === TICKETS_PATH ? hashType === null : resolvedPath.startsWith(TICKETS_PATH + '/');
      } else if (itemPath === '/' || sectionOverviewPaths.has(itemPath)) {
        // The home page, and a section's overview entry, are lit on their own path only.
        matches = resolvedPath === itemPath;
      } else {
        matches = resolvedPath === itemPath || resolvedPath.startsWith(itemPath + '/');
      }
      const matchLen = item.activePaths
        ? Math.max(...item.activePaths.map((p) => p.length))
        : itemPath.length;
      if (matches && matchLen > bestLen) {
        best = item.href;
        bestLen = matchLen;
      }
    }
    return best;
  }, [resolvedPath, currentHash, extensionsSection]);

  // Auto-expand: the section containing the active page should be expanded.
  // Falls back to the extensions section (not covered by the static
  // `sectionForHref`) when the active href belongs to it. A page with no entry
  // under a section's overview opens that section (#14388).
  const activeSectionId = activeHref
    ? (sectionForHref(activeHref)
        ?? (extensionsSection && extensionsSection.items.some((item) => item.href === activeHref)
          ? extensionsSection.id
          : null))
    : sectionForPath(resolvedPath);

  // --- Expanded sections state (with auto-expand for active page) ----------
  // Start empty to match server render; hydrate from localStorage in effect
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const saved = readExpandedSections();
    if (Object.keys(saved).length > 0) setExpandedSections(saved);
  }, []);

  const toggleSection = useCallback((sectionId: string) => {
    setExpandedSections((prev) => {
      // Determine current effective state: explicit toggle takes precedence, then auto-expand
      const currentlyExpanded = sectionId in prev ? prev[sectionId] : sectionId === activeSectionId;
      const next = { ...prev, [sectionId]: !currentlyExpanded };
      saveExpandedSections(next);
      return next;
    });
  }, [activeSectionId]);

  // Collapse every section except the one holding the active page, which stays
  // open so the user never loses sight of where they are. Writes an explicit
  // flag for every section so auto-expand can't silently re-open a sibling.
  const collapseAllExceptActive = useCallback(() => {
    const next: Record<string, boolean> = {};
    for (const section of navSections) {
      next[section.id] = section.id === activeSectionId;
    }
    if (extensionsSection) {
      next[extensionsSection.id] = extensionsSection.id === activeSectionId;
    }
    setExpandedSections(next);
    saveExpandedSections(next);
  }, [activeSectionId, extensionsSection]);

  // --- Sidebar mode cycling ------------------------------------------------
  // Reads refs (not state) so the one-time window listener below never goes
  // stale — the `[` shortcut dispatches SIDEBAR_CYCLE_MODE_EVENT. On the tablet
  // rail the same control toggles the peek instead of the desktop preference.
  const isTabletRailRef = useRef(isTabletRail);
  isTabletRailRef.current = isTabletRail;
  const cycleMode = useCallback(() => {
    if (isTabletRailRef.current) {
      setPeek((prev) => !prev);
      return;
    }
    const current = modeRef.current;
    const next: SidebarMode = current === 'open' ? 'hover' : current === 'hover' ? 'collapsed' : 'open';
    setMode(next);
    try { localStorage.setItem('sidebar-mode', next); } catch { /* Storage unavailable */ }
  }, []);

  useEffect(() => {
    window.addEventListener(SIDEBAR_CYCLE_MODE_EVENT, cycleMode);
    return () => window.removeEventListener(SIDEBAR_CYCLE_MODE_EVENT, cycleMode);
  }, [cycleMode]);

  // Determine if a section is expanded (explicit toggle OR auto-expand)
  const isSectionExpanded = useCallback((sectionId: string): boolean => {
    // If user has explicitly toggled this section, respect that
    if (sectionId in expandedSections) return expandedSections[sectionId];
    // Otherwise auto-expand if it contains the active page
    return sectionId === activeSectionId;
  }, [expandedSections, activeSectionId]);

  const deletionRequestsCount = useDeletionRequestsBadge(isPlatformAdmin);
  const pendingApprovalsCount = usePendingApprovalsBadge();

  // --- Render a single nav item -------------------------------------------
  // Whether a nav item passes all visibility gates (feature flag, platform
  // admin, partner scope, permission). Kept in sync with the early returns in
  // `renderNavItem` below so section-header visibility (renderCollapsibleSection)
  // matches what actually renders — a section whose items are all filtered out
  // must not show an empty header that expands to nothing.
  const navGateContext: NavGateContext = {
    isPlatformAdmin,
    permissions,
    getScope: () => jwtScope,
    autopayEnabled,
    toolSourcesEnabled,
    flowsEnabled,
    preAssignmentEnabled,
    aiForOfficeEnabled,
    wispEnabled,
    serviceManagementMode,
    canManagePartnerWide,
    holdingAreaTriage,
    // Extension names from the validated `/extensions/<name>/…` nav hrefs.
    loadedExtensions: extensionNavLinks.map((link) => link.href.split('/')[2]).filter(Boolean),
    previewFeatures,
  };
  const isNavItemVisible = (item: NavItem): boolean => {
    if (item.requiresAiOperatorTasks && !aiOperatorTasksEnabled) return false;
    if (!isNavGateVisible(item, navGateContext)) return false;
    // #10135: a settings hub link (Settings → AI) never leads to an empty page —
    // it shows only while one of the hub's cards passes the same gates.
    if (item.hubGroup) {
      // The hub has no permission of its own, so keep it hidden until the
      // permission set is known (like every permission-gated item) rather than
      // flashing it on the server render for users who can open none of it.
      if (permissions === undefined) return false;
      return SETTINGS_CATALOG.some(
        (entry) => entry.group === item.hubGroup && !entry.sidebarOnly && isNavGateVisible(entry, navGateContext),
      );
    }
    return true;
  };

  const renderNavItem = (item: NavItem, surface: NavSurface = 'sidebar') => {
    if (!isNavItemVisible(item)) return null;
    const isActive = item.href === activeHref;
    const linkHref = navItemHref(item, flowsEnabled);
    const labels = surface === 'sidebar' ? showLabels : true;
    const badgeCount =
      item.badgeKind === 'deletion-requests'
        ? deletionRequestsCount
        : item.badgeKind === 'approvals'
          ? pendingApprovalsCount
          : undefined;
    const showBadge = typeof badgeCount === 'number' && badgeCount > 0;
    const label = item.labelKey ? t(/* i18n-dynamic */ item.labelKey, { defaultValue: item.name }) : item.name;
    // #10135 (Review Focus 1): Wisp is never hidden and never plain chat — when
    // the server has it off the entry stays, locked, with the reason. The link
    // still opens /wisp, which shows the same lock.
    const lockedReason = item.lockedWhenWispOff && wispServer === 'off' ? t('nav.wispLockedServer') : null;
    // #12310: the icon rail has no room for the Preview tag, so its tooltip and
    // accessible name carry it.
    const railLabel = item.previewTag ? `${label} (${t('nav.previewTag')})` : label;
    return (
      <a
        data-testid={lockedReason ? 'nav-wisp-locked' : (item.testId ?? (item.href === '/billing/autopay' ? 'autopay-nav' : undefined))}
        key={item.name}
        href={linkHref}
        aria-current={isActive ? 'page' : undefined}
        title={lockedReason ?? (labels ? undefined : railLabel)}
        onClick={(event) => {
          if (surface === 'mobile') closeMobileMenu();
          // `/tickets#type=<t>` while already on /tickets: Astro's router would
          // pushState it silently (no hashchange), leaving TicketsPage's
          // useHashState filter stale (#8682 sweep). Cross-page clicks fall
          // through to the router untouched.
          claimSamePageHashClick(event, linkHref);
        }}
        className={cn(
          'flex items-center gap-3 rounded-md py-2 text-sm font-medium transition-colors',
          // Icon rail: no horizontal padding, center the icon in the full row so
          // the highlight box and icon share the rail's centre line regardless
          // of the available width.
          labels ? 'px-3' : 'justify-center',
          isActive
            ? 'bg-primary text-primary-foreground'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground'
        )}
      >
        <item.icon className="h-5 w-5 shrink-0" aria-hidden="true" />
        {/* The icon rail still names every link: the tooltip (`title`) is not
            reliably announced, and is absent on touch. */}
        {labels ? <span className="truncate flex-1">{label}</span> : <span className="sr-only">{railLabel}</span>}
        {/* #12310: `currentColor` keeps the tag legible on the active (primary) row too. */}
        {item.previewTag && labels && (
          <span
            data-testid="nav-preview-tag"
            className="shrink-0 rounded border border-current px-1.5 chart-legend-xs font-medium opacity-80"
          >
            {t('nav.previewTag')}
          </span>
        )}
        {lockedReason && (
          <>
            {labels && <Lock data-testid="nav-wisp-lock-icon" className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span className="sr-only">{lockedReason}</span>
          </>
        )}
        {item.feature && <MaturityBadge feature={item.feature} variant="tag" iconRail={!labels} />}
        {labels && showBadge && (
          <span
            className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-500/20 px-1.5 chart-legend-xs font-semibold text-amber-800 dark:bg-amber-500/30 dark:text-amber-200"
            aria-label={
              item.badgeKind === 'approvals'
                ? t('nav.pendingApprovals', { count: badgeCount })
                : `${badgeCount} pending`
            }
          >
            {badgeCount! > 99 ? '99+' : badgeCount}
          </span>
        )}
      </a>
    );
  };

  // --- Recent group (devices + named records, newest first) -----------------
  // Renders only after mount: the recents store is filled client-side by
  // GlobalShortcuts, so the server HTML never has it. Not shown in the icon rail.
  const renderRecentGroup = (forMobileOverlay = false) => {
    const labels = forMobileOverlay ? true : showLabels;
    if (!hydrated || !labels || recentEntries.length === 0) return null;
    const toggleLabel = recentExpanded ? t('layout.sidebar.hideRecent') : t('layout.sidebar.showRecent');
    return (
      <div key="recent-group" data-testid="sidebar-recent-group">
        <button
          type="button"
          data-testid="sidebar-recent-toggle"
          onClick={toggleRecent}
          aria-expanded={recentExpanded}
          aria-label={toggleLabel}
          title={toggleLabel}
          className="flex items-center justify-between w-full px-2 py-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
          style={{ fontSize: '12px' }}
        >
          <span>{t('layout.sidebar.recent')}</span>
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 transition-transform duration-200',
              recentExpanded ? 'rotate-0' : '-rotate-90'
            )}
          />
        </button>
        {recentExpanded && (
          <ul data-testid="sidebar-recent" aria-label={t('layout.sidebar.recent')} className="mt-0.5 space-y-0.5">
            {recentEntries.map((entry) => {
              const Icon = RECENT_ENTRY_ICONS[entry.kind];
              return (
                <li key={entry.href} data-kind={entry.kind}>
                  <a
                    href={entry.href}
                    title={entry.label}
                    onClick={forMobileOverlay ? () => closeMobileMenu() : undefined}
                    className="flex items-center gap-2 rounded-md py-1.5 pl-3 pr-3 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
                    <span className="truncate">{entry.label}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  };

  // Top-level items, with the Recent group directly under Dashboard.
  const renderTopLevelNav = (forMobileOverlay = false) =>
    topLevelNav.map((item) => (
      <Fragment key={item.name}>
        {renderNavItem(item, forMobileOverlay ? 'mobile' : 'sidebar')}
        {item.href === '/' && renderRecentGroup(forMobileOverlay)}
      </Fragment>
    ));

  // --- A section's links, grouped under their headings ----------------------
  const renderSectionItems = (section: NavSection, surface: NavSurface) =>
    groupByHeading(section.items).map((run) => {
      if (!run.heading) return run.items.map((item) => renderNavItem(item, surface));
      // A heading over nothing is noise (Review Focus 3): drop it
      // when every member is hidden by its gates.
      if (!run.items.some(isNavItemVisible)) return null;
      const heading = section.headings?.[run.heading];
      const headingId = `nav-heading-${section.id}-${run.heading}${surface === 'sidebar' ? '' : `-${surface}`}`;
      return (
        <div key={`heading:${run.heading}`} role="group" aria-labelledby={headingId}>
          <div
            id={headingId}
            data-testid={`nav-heading-${run.heading}`}
            className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground/80"
          >
            {heading
              ? t(/* i18n-dynamic */ heading.labelKey, { defaultValue: heading.label })
              : run.heading}
          </div>
          <div className="ml-3 border-l pl-1">
            {run.items.map((item) => renderNavItem(item, surface))}
          </div>
        </div>
      );
    });

  // --- Render a collapsible section ----------------------------------------
  const renderCollapsibleSection = (section: NavSection, forMobileOverlay = false) => {
    // Hide the whole section (header + divider) when every item is filtered out
    // by permissions/scope/flags — otherwise a permission-limited user sees an
    // empty group header that expands to nothing (#1629 follow-up).
    // Section-level module gate first: a hidden module takes the header and the
    // divider with it, not just the links.
    if (section.requiresModule === 'service_management' && serviceManagementMode !== 'native') return null;
    if (!section.items.some(isNavItemVisible)) return null;

    const expanded = isSectionExpanded(section.id);
    const labels = forMobileOverlay ? true : showLabels;
    const surface: NavSurface = forMobileOverlay ? 'mobile' : 'sidebar';
    const sectionLabel = section.labelKey
      ? t(/* i18n-dynamic */ section.labelKey, { defaultValue: section.label })
      : section.label;

    return (
      <div key={section.id} data-testid={`nav-section-${section.id}`}>
        <div className="my-2 border-t" />
        {/* Icon rail: the section icon opens the section beside the sidebar. */}
        {!labels ? (
          <RailSectionFlyout
            sectionId={section.id}
            // A section key is a Beta key: the rail trigger and the flyout heading carry it.
            label={section.feature ? `${sectionLabel} (${t('pages:maturity.beta')})` : sectionLabel}
            icon={section.icon}
            active={section.id === activeSectionId}
            renderLinks={() => renderSectionItems(section, 'flyout')}
          />
        ) : (
          <button
            data-testid={`nav-section-toggle-${section.id}`}
            aria-expanded={expanded}
            onClick={() => toggleSection(section.id)}
            className="flex items-center justify-between w-full px-2 py-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
            style={{ fontSize: '12px' }}
          >
            <span className="flex items-center gap-2">
              <span>{sectionLabel}</span>
              {section.feature && <MaturityBadge feature={section.feature} variant="tag" />}
            </span>
            <ChevronDown
              className={cn(
                'h-3.5 w-3.5 transition-transform duration-200',
                expanded ? 'rotate-0' : '-rotate-90'
              )}
            />
          </button>
        )}
        {/* Animated expand/collapse container */}
        {labels && (
          <div
            className={cn(
              'nav-section-content',
              expanded && 'nav-section-expanded'
            )}
            aria-hidden={!expanded}
            inert={!expanded || undefined}
          >
            <div>{renderSectionItems(section, surface)}</div>
          </div>
        )}
        {/* In collapsed mode, show nothing for children */}
      </div>
    );
  };

  // --- Toggle button icon --------------------------------------------------
  const ToggleIcon = isTabletRail
    ? (tabletPeek ? ChevronLeft : ChevronRight)
    : effectiveMode === 'open' ? ChevronLeft : effectiveMode === 'hover' ? ChevronsLeft : ChevronRight;
  const toggleTitle = isTabletRail
    ? (tabletPeek ? t('layout.sidebar.collapse') : t('layout.sidebar.expand'))
    : effectiveMode === 'open' ? t('layout.sidebar.autoHide') : effectiveMode === 'hover' ? t('layout.sidebar.collapse') : t('layout.sidebar.expand');

  // --- Shared CSS for expand/collapse animation ----------------------------
  const sectionAnimCss = (
    <style>{`
      .nav-section-content {
        display: grid;
        grid-template-rows: 0fr;
        transition: grid-template-rows 200ms ease-out;
      }
      .nav-section-content.nav-section-expanded {
        grid-template-rows: 1fr;
      }
      .nav-section-content > div {
        overflow: hidden;
      }
    `}</style>
  );

  // --- Desktop sidebar shell -----------------------------------------------
  const sidebarContent = (
    <aside
      ref={asideRef}
      className={cn(
        'flex h-full flex-col border-r bg-card transition-shadow duration-200',
        // Hide completely on mobile — the overlay handles it
        isMobile && 'hidden',
        // z-30: app-chrome overlay band. In-page sticky chrome (e.g. the quote/
        // invoice workspace header at z-20) must slide UNDER the popped-out
        // sidebar, not over it; page content < in-page sticky (10–20) <
        // chrome overlays (30–40) < modals/menus (50).
        overlayShell && 'absolute inset-y-0 left-0 z-30',
        overlayShell && showLabels && 'shadow-xl',
        showLabels ? 'w-64' : 'w-16'
      )}
      onMouseEnter={effectiveMode === 'hover' ? () => setHovered(true) : undefined}
      onMouseLeave={effectiveMode === 'hover' ? () => setHovered(false) : undefined}
    >
      {sectionAnimCss}

      <div className="flex h-16 items-center justify-between border-b px-4">
        <BrandHeader logoUrl={brandLogoUrl} name={brandName} showLabel={showLabels} />
        <div className="flex items-center gap-1">
          {/* Collapse every section except the active one. Only meaningful when
              section labels (and thus expandable groups) are shown. */}
          {showLabels && (
            <button
              onClick={collapseAllExceptActive}
              title={t('layout.sidebar.collapseSections')}
              aria-label={t('layout.sidebar.collapseSections')}
              className="rounded-md p-1.5 hover:bg-muted"
            >
              <ChevronsDownUp className="h-5 w-5" />
            </button>
          )}
          {/* Desktop: cycles the saved mode. Tablet: peeks the labelled sidebar. */}
          <button
            type="button"
            data-testid="sidebar-mode-toggle"
            onClick={cycleMode}
            title={toggleTitle}
            aria-label={toggleTitle}
            aria-expanded={isTabletRail ? tabletPeek : undefined}
            className="rounded-md p-1.5 hover:bg-muted"
          >
            <ToggleIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Stable gutter only with labels: it stops the labels shifting when a
          section expands and a scrollbar appears. In the 64px icon rail it
          would eat ~15px of a 48px content box on classic scrollbars, pushing
          the icons off-centre (see Sidebar.collapsedrail.test.tsx).
          `relative` makes the nav the containing block of the sr-only labels
          inside it, so they scroll and clip with it instead of extending the
          app frame below the window (#14038). */}
      <nav
        ref={navScrollRef}
        data-tour="sidebar-nav"
        className="sidebar-nav relative flex-1 min-h-0 space-y-1 overflow-y-auto p-2"
        style={{ scrollbarGutter: showLabels ? 'stable' : 'auto' }}
      >
        {renderTopLevelNav()}
        {navSections.map((section) => renderCollapsibleSection(section))}
        {extensionsSection && renderCollapsibleSection(extensionsSection)}
      </nav>

      {showLabels && (
        <div className="border-t px-4 py-2 text-[11px] text-muted-foreground">
          <p>
            Web <VersionSpan version={WEB_VERSION} latest={latestVersion} component="Web" />
            {apiVersion && apiVersion !== 'unavailable' && (
              <>
                {' · '}API <VersionSpan version={apiVersion} latest={latestVersion} component="API" />
              </>
            )}
            {apiVersion === 'unavailable' && ' · API unavailable'}
          </p>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event(REOPEN_EVENT))}
            className="hover:text-foreground hover:underline"
          >
            {t('whatsNew.link')}
          </button>
        </div>
      )}
    </aside>
  );

  // --- Mobile overlay sidebar ----------------------------------------------
  const mobileOverlay = mobileDrawerOpen && (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-background/80 backdrop-blur-xs"
        onClick={closeMobileMenu}
        aria-hidden="true"
      />
      {/* Slide-out sidebar */}
      <aside
        ref={mobileDrawerRef}
        id="mobile-nav-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('layout.header.menu')}
        tabIndex={-1}
        onKeyDown={handleMobileDrawerKeyDown}
        className="fixed inset-y-0 left-0 z-50 w-64 overflow-y-auto border-r bg-card shadow-lg focus:outline-hidden"
      >
        {sectionAnimCss}

        <div className="flex h-16 items-center justify-between border-b px-4">
          <BrandHeader logoUrl={brandLogoUrl} name={brandName} showLabel />
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={collapseAllExceptActive}
              title={t('layout.sidebar.collapseSections')}
              aria-label={t('layout.sidebar.collapseSections')}
              className="rounded-md p-1.5 hover:bg-muted"
            >
              <ChevronsDownUp className="h-5 w-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={closeMobileMenu}
              className="rounded-md p-1.5 hover:bg-muted"
              title={t('layout.sidebar.closeMenu')}
              aria-label={t('layout.sidebar.closeMenu')}
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <nav className="sidebar-nav flex-1 min-h-0 space-y-1 overflow-y-auto p-2">
          {renderTopLevelNav(true)}
          {navSections.map((section) => renderCollapsibleSection(section, true))}
          {extensionsSection && renderCollapsibleSection(extensionsSection, true)}
        </nav>
      </aside>
    </>
  );

  // --- Final render --------------------------------------------------------

  // On mobile, render only the overlay (no desktop sidebar at all)
  if (isMobile) {
    return <>{mobileOverlay}</>;
  }

  // One wrapper in every desktop mode so switching modes never remounts the
  // sidebar (a remount drops focus from the toggle the user just pressed and
  // resets the nav's scroll). Overlay modes float the sidebar over a fixed
  // 64px spacer so the page doesn't shift.
  return (
    <div data-testid="sidebar-shell" className={cn('relative flex shrink-0', overlayShell && 'w-16')}>
      {sidebarContent}
    </div>
  );
}

export function VersionSpan({
  version,
  latest,
  component,
}: {
  version: string;
  latest: string | null;
  component: 'Web' | 'API';
}) {
  if (!latest) {
    return <span title={`${component} ${version} — latest version unknown`}>{version}</span>;
  }
  const cmp = semverCompare(version, latest);
  if (cmp === null) {
    return <span title={`${component} ${version} — latest version unknown`}>{version}</span>;
  }
  if (cmp < 0) {
    return (
      <span
        className="text-red-500/80"
        title={`${component} ${version} — update available (latest ${latest})`}
      >
        {version}
      </span>
    );
  }
  return (
    <span
      className="text-green-500/70"
      title={`${component} ${version} — up to date`}
    >
      {version}
    </span>
  );
}
