import {
  BadgeCheck,
  BookOpen,
  Bot,
  Braces,
  Building,
  Building2,
  BrainCircuit,
  ClipboardList,
  CreditCard,
  FileCheck,
  FileCode,
  FileSpreadsheet,
  Fingerprint,
  Key,
  KeyRound,
  LayoutTemplate,
  Cpu,
  ListChecks,
  MapPin,
  Plug,
  Puzzle,
  Tags,
  Ticket,
  UserCircle,
  Users,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import type { NavGate } from './navGates';

/**
 * The complete catalogue of settings screens (#6220). Single source of truth for
 * the /settings index page, which the one Settings entry of the sidebar opens:
 * it shows everything except `sidebarOnly` hubs, and a hub page (/settings/ai)
 * shows one group. Gates live here once and are evaluated by `isNavGateVisible`,
 * the predicate the sidebar uses, so the two surfaces can never disagree
 * (settings rule 8: every screen is in the nav, at one URL). Navigation only —
 * no setting changes home.
 *
 * `labelKey` is resolved with `t()` against the `common` namespace by default;
 * entries that have no `nav.*` label use an explicit `pages:` key.
 */
export const SETTINGS_GROUPS = [
  'account',
  'billing',
  'devices',
  'data',
  'ai',
  'integrations',
] as const;
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

export interface SettingsCatalogEntry extends NavGate {
  id: string;
  /** English fallback label. */
  name: string;
  labelKey: string;
  /** Optional one-line description key (searched too). */
  descriptionKey?: string;
  href: string;
  icon: LucideIcon;
  group: SettingsGroup;
  /**
   * A group hub (e.g. Settings → AI), not a settings screen: never a card on
   * /settings or a hub, and never a palette search hit.
   */
  sidebarOnly?: boolean;
}

const card = (id: string, field: 'title' | 'description') => `pages:settingsIndex.cards.${id}.${field}`;

export const SETTINGS_CATALOG: SettingsCatalogEntry[] = [
  // Account & Access
  // The page, whichever tab is open, reads GET /orgs/partners/me (organizations:read).
  { id: 'partner', name: 'Partner', labelKey: 'nav.partner', descriptionKey: 'settings:partnerSettingsCard.description', href: '/settings/partner', icon: Building, group: 'account', partnerScopeOnly: true, requiredPermission: { resource: 'organizations', action: 'read' } },
  { id: 'organizations', name: 'Organizations', labelKey: 'nav.organizations', descriptionKey: card('organizations', 'description'), href: '/organizations', icon: Building2, group: 'account', partnerScopeOnly: true, requiredPermission: { resource: 'organizations', action: 'read' } },
  // #9794: the Sites list (site records, not a setting) — its nav home is
  // Fleet Management; listed here so /settings still finds it. Same gate as
  // the sidebar item: sites:read, every scope.
  { id: 'sites', name: 'Sites', labelKey: 'nav.sites', descriptionKey: 'settings:sites.page.description', href: '/sites', icon: MapPin, group: 'account', requiredPermission: { resource: 'sites', action: 'read' } },
  // Users + Roles are both served by the users routes (users:read).
  { id: 'users', name: 'Users', labelKey: 'nav.users', descriptionKey: card('users', 'description'), href: '/settings/users', icon: Users, group: 'account', refusesLimitedPartnerUser: true, requiredPermission: { resource: 'users', action: 'read' } },
  { id: 'roles', name: 'Roles', labelKey: 'nav.roles', descriptionKey: card('roles', 'description'), href: '/settings/roles', icon: KeyRound, group: 'account', refusesLimitedPartnerUser: true, requiredPermission: { resource: 'users', action: 'read' } },
  { id: 'sso', name: 'SSO', labelKey: 'nav.sso', descriptionKey: card('sso', 'description'), href: '/settings/sso', icon: Fingerprint, group: 'account', requiredPermission: { resource: 'sso', action: 'admin' } },
  { id: 'access-reviews', name: 'Access Reviews', labelKey: 'nav.accessReviews', descriptionKey: card('accessReviews', 'description'), href: '/settings/access-reviews', icon: FileCheck, group: 'account', refusesLimitedPartnerUser: true, requiredPermission: { resource: 'users', action: 'read' } },
  { id: 'profile', name: 'My profile', labelKey: card('profile', 'title'), descriptionKey: card('profile', 'description'), href: '/settings/profile', icon: UserCircle, group: 'account' },
  { id: 'api-keys', name: 'API keys', labelKey: card('apiKeys', 'title'), descriptionKey: card('apiKeys', 'description'), href: '/settings/api-keys', icon: Key, group: 'account', requiredPermission: { resource: 'organizations', action: 'read' } },
  { id: 'partner-service-principals', name: 'Service principals', labelKey: card('partnerServicePrincipals', 'title'), descriptionKey: card('partnerServicePrincipals', 'description'), href: '/settings/partner-service-principals', icon: KeyRound, group: 'account', partnerScopeOnly: true, requiredPermission: { resource: 'organizations', action: 'read' } },

  // Billing & Service Desk
  { id: 'billing-payments', name: 'Payments', labelKey: 'nav.payments', descriptionKey: card('billingPayments', 'description'), href: '/settings/billing#payments',
    icon: CreditCard, group: 'billing', partnerScopeOnly: true,
    requiredPermission: { resource: 'billing', action: 'manage' } },
  { id: 'billing', name: 'Billing', labelKey: 'nav.billing', descriptionKey: card('billing', 'description'), href: '/settings/billing', icon: CreditCard, group: 'billing', partnerScopeOnly: true, requiredPermission: { resource: 'invoices', action: 'write' } },
  { id: 'plan', name: 'Plan & features', labelKey: 'nav.planAndFeatures', descriptionKey: card('plan', 'description'), href: '/settings/plan', icon: BadgeCheck, group: 'billing', partnerScopeOnly: true },
  { id: 'ticketing', name: 'Ticketing', labelKey: 'nav.ticketing', descriptionKey: card('ticketing', 'description'), href: '/settings/ticketing', icon: Ticket, group: 'billing', partnerScopeOnly: true },
  { id: 'ticket-checklist-templates', name: 'Ticket checklist templates', labelKey: card('ticketChecklistTemplates', 'title'), descriptionKey: card('ticketChecklistTemplates', 'description'), href: '/settings/ticketing#templates', icon: ClipboardList, group: 'billing', partnerScopeOnly: true, requiredPermission: { resource: 'tickets', action: 'read' } },
  { id: 'catalog', name: 'Product Catalog', labelKey: 'nav.productCatalog', descriptionKey: card('catalog', 'description'), href: '/settings/catalog', icon: Tags, group: 'billing', partnerScopeOnly: true, requiredPermission: { resource: 'catalog', action: 'read' } },
  { id: 'deliverable-templates', name: 'Deliverable Templates', labelKey: 'nav.deliverableTemplates', descriptionKey: card('deliverableTemplates', 'description'), href: '/settings/deliverable-templates', icon: LayoutTemplate, group: 'billing', partnerScopeOnly: true, requiredPermission: { resource: 'contracts', action: 'read' } },

  // Devices & Enrollment
  { id: 'enrollment-keys', name: 'Enrollment Keys', labelKey: 'nav.enrollmentKeys', descriptionKey: card('enrollmentKeys', 'description'), href: '/settings/enrollment-keys', icon: Key, group: 'devices', requiredPermission: { resource: 'organizations', action: 'read' } },

  // Automation & Data
  { id: 'custom-fields', name: 'Custom Fields', labelKey: 'nav.customFields', descriptionKey: card('customFields', 'description'), href: '/settings/custom-fields', icon: ListChecks, group: 'data', requiredPermission: { resource: 'devices', action: 'read' } },
  { id: 'variables', name: 'Variables', labelKey: 'nav.variables', descriptionKey: card('variables', 'description'), href: '/settings/variables', icon: Braces, group: 'data', requiredPermission: { resource: 'variables', action: 'read' } },
  // Tool Catalog W05 (#5220): the one home of the flow caps (partner default, org lower-only override).
  { id: 'flow-limits', name: 'Flow limits', labelKey: card('flowLimits', 'title'), descriptionKey: card('flowLimits', 'description'), href: '/settings/flow-limits', icon: Workflow, group: 'data', requiresFlows: true, requiredPermission: { resource: 'automations', action: 'read' } },

  // AI
  // W04 (#10135): the Settings → AI hub (/settings/ai renders this group). Its
  // cards are the entries below, which /settings shows too, so the menu does
  // not link the hub itself: it is for links that point at AI settings.
  { id: 'ai', name: 'AI', labelKey: 'nav.sectionAi', href: '/settings/ai', icon: BrainCircuit, group: 'ai', sidebarOnly: true },
  { id: 'ai-agents', name: 'AI Agents', labelKey: 'nav.aiAgents', descriptionKey: card('aiAgents', 'description'), href: '/settings/ai-agents', icon: Bot, group: 'ai', requiredPermission: { resource: 'ai_agents', action: 'read' } },
  { id: 'ai-usage', name: 'AI Usage', labelKey: 'nav.aiUsage', descriptionKey: card('aiUsage', 'description'), href: '/settings/ai-usage', icon: BrainCircuit, group: 'ai', partnerScopeOnly: true, requiredPermission: { resource: 'ai_sessions', action: 'use' } },
  { id: 'ai-models', name: 'AI Providers & Models', labelKey: 'nav.aiProvidersModels', descriptionKey: card('aiModels', 'description'), href: '/settings/partner#ai-provider', icon: Cpu, group: 'ai', refusesLimitedPartnerUser: true, partnerScopeOnly: true, requiredPermission: { resource: 'billing', action: 'manage' }, alsoRequiredPermissions: [{ resource: 'organizations', action: 'read' }] },
  { id: 'ai-script-authoring', name: 'Script authoring', labelKey: 'nav.scriptAuthoring', descriptionKey: card('aiScriptAuthoring', 'description'), href: '/settings/ai-script-authoring', icon: FileCode, group: 'ai', requiredPermission: { resource: 'ai_agents', action: 'read' }, feature: 'script_ai' },
  { id: 'wisp-memory', name: 'Wisp memory', labelKey: card('wispMemory', 'title'), descriptionKey: card('wispMemory', 'description'), href: '/settings/wisp-memory', icon: BrainCircuit, group: 'ai', requiresWisp: true, requiredPermission: { resource: 'ai_sessions', action: 'use' }, feature: 'wisp' },
  { id: 'tool-sources', name: 'Tool Sources', labelKey: 'nav.toolSources', descriptionKey: card('toolSources', 'description'), href: '/settings/tool-sources', icon: Plug, group: 'ai', requiresToolSources: true, requiredPermission: { resource: 'tool_sources', action: 'read' } },
  // The workspace extension's sources page (ee/workspace); listed only when the
  // extension is loaded for this user.
  { id: 'knowledge-sources', name: 'Knowledge sources', labelKey: 'nav.aiKnowledgeSources', descriptionKey: card('knowledgeSources', 'description'), href: '/extensions/workspace/sources', icon: BookOpen, group: 'ai', requiresExtension: 'workspace', feature: 'knowledge_sources' },

  // Integrations
  { id: 'integrations', name: 'Integrations', labelKey: 'nav.integrations', descriptionKey: card('integrations', 'description'), href: '/integrations', icon: Plug, group: 'integrations' },
  { id: 'connected-apps', name: 'Connected Apps', labelKey: card('connectedApps', 'title'), descriptionKey: card('connectedApps', 'description'), href: '/settings/connected-apps', icon: Puzzle, group: 'integrations', refusesLimitedPartnerUser: true, partnerScopeOnly: true, requiredPermission: { resource: 'connected_apps', action: 'read' }, feature: 'mcp_oauth' },
  { id: 'office-addin-bindings', name: 'Outlook Add-in Bindings', labelKey: card('officeAddinBindings', 'title'), descriptionKey: card('officeAddinBindings', 'description'), href: '/settings/office-addin-bindings', icon: FileSpreadsheet, group: 'integrations', refusesLimitedPartnerUser: true, partnerScopeOnly: true },
];
