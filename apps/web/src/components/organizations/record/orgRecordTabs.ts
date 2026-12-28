import type { PermissionAction, PermissionResource } from '@breeze/shared';
import { permittedTabs, recordTabInHash } from '@/components/shared/record/recordTabHash';
import type { Permission } from '@/stores/auth';
import type { ServiceManagementMode } from '@/stores/orgStore';

/**
 * The organization record's tab registry (#5075 W01).
 *
 * Declaration order is render order — `visibleTabs` filters, it never reorders,
 * so the strip reads the same for every user regardless of which grants they
 * hold.
 */
export const ORG_RECORD_TABS = [
  'overview',
  'contacts',
  'sites',
  'devices',
  'tickets',
  'billing',
  'service',
  'documents',
  'trust',
  'users',
  'activity',
] as const;

export type OrgRecordTab = (typeof ORG_RECORD_TABS)[number];

/**
 * Partner-level Service Management mode, stored on `partners` (#5075 W04).
 * Re-exported from the store — one definition, so the tab gate and the runtime
 * value can never disagree about what the modes are.
 */
export type { ServiceManagementMode } from '@/stores/orgStore';

type Grant = { resource: PermissionResource; action: PermissionAction };

/**
 * Grants that unlock each tab, ANY-of.
 *
 * An EMPTY array means "no extra grant" — not "ungated": reaching the record at
 * all requires `organizations:read`, and overview/contacts/sites are served by
 * that same read. Every tab has an entry so a tab added later cannot become
 * ungated by omission (pinned by a test).
 *
 * Deviation from the plan's `Record<tab, Grant | null>`: Contracts & Billing
 * stacks contracts, invoices and quotes, and a user holding only one of those
 * reads still has something to see there — a single-grant shape could only
 * express that by picking one and hiding the tab from half the users who can
 * use it.
 */
export const TAB_PERMISSION: Record<OrgRecordTab, ReadonlyArray<Grant>> = {
  overview: [],
  contacts: [],
  sites: [],
  devices: [{ resource: 'devices', action: 'read' }],
  tickets: [{ resource: 'tickets', action: 'read' }],
  billing: [
    { resource: 'contracts', action: 'read' },
    { resource: 'invoices', action: 'read' },
    { resource: 'quotes', action: 'read' },
    // W02: signed agreements are filed against the org and surface on this tab
    // in W3. ANY-of, so a user holding only agreements:read can reach them
    // without also being granted billing authority.
    { resource: 'agreements', action: 'read' },
  ],
  // Service deliverables (#5573 W01) live under the contracts read: they are
  // what a contract promises, so anyone who can read contracts can see them.
  service: [{ resource: 'contracts', action: 'read' }],
  // Org document library (#5573 W03). Its OWN grant, not contracts:read: a
  // technician may file runbooks without billing authority. Deliberately NOT
  // part of SERVICE_MANAGEMENT_TABS either — runbooks, baselines and exports
  // stay relevant when a partner runs ticketing in an external PSA, so `off`
  // and `external` must not hide the library.
  documents: [{ resource: 'documents', action: 'read' }],
  // Trust Center (#8768): visible with organizations:read, like the other
  // read-only tabs; every mutation in the tab is gated on organizations:write
  // by the component (plan 19.12).
  trust: [],
  // The people who sign in for this organization (#12683). The grant is only
  // half of the gate: see FULL_PARTNER_TABS.
  users: [{ resource: 'users', action: 'read' }],
  activity: [{ resource: 'audit', action: 'read' }],
};

/**
 * Tabs whose routes refuse every partner member without access to all
 * organizations, whatever they are granted (#12683 spec D1): that member gets
 * no tab instead of a 403.
 */
export const FULL_PARTNER_TABS: ReadonlySet<OrgRecordTab> = new Set<OrgRecordTab>(['users']);

/**
 * The tabs the Service Management module owns. `off` hides both; `external`
 * keeps Tickets (it lists shadow rows that link into the PSA) and hides
 * Contracts & Billing, whose system of record is then the PSA (spec Part 2).
 */
export const SERVICE_MANAGEMENT_TABS: ReadonlySet<OrgRecordTab> = new Set<OrgRecordTab>(['tickets', 'billing']);

const MODE_HIDDEN_TABS: Record<ServiceManagementMode, ReadonlySet<OrgRecordTab>> = {
  native: new Set<OrgRecordTab>(),
  off: SERVICE_MANAGEMENT_TABS,
  // Derived, not a second hand-written list: "external hides everything the
  // module owns EXCEPT Tickets" stays true when a third service-management tab
  // is added, instead of that tab silently staying visible in external mode
  // because nobody remembered to edit a duplicate set.
  external: new Set<OrgRecordTab>([...SERVICE_MANAGEMENT_TABS].filter((tab) => tab !== 'tickets')),
};

/**
 * `'#tickets'` / `'tickets'` → `'tickets'`; a nested in-tab deep link such
 * as `#contacts/<id>/verification` keeps its owning tab (so does a list's own `&key=value` hash keys); anything else →
 * undefined. The record page reads its hash with the same function.
 */
export function tabFromHash(hash: string): OrgRecordTab | undefined {
  return recordTabInHash(hash, ORG_RECORD_TABS);
}

/** The tabs the record has in a Service Management mode, whoever looks at it. */
export function tabsInMode(mode: ServiceManagementMode): OrgRecordTab[] {
  const hidden = MODE_HIDDEN_TABS[mode] ?? MODE_HIDDEN_TABS.native;
  return ORG_RECORD_TABS.filter((tab) => !hidden.has(tab));
}

/**
 * Which tabs this user sees, in declaration order, by the record layout's own
 * rule.
 *
 * `permissions` is `undefined` while `/users/me` is in flight; gated tabs stay
 * hidden until the grants are known rather than appearing and then vanishing.
 *
 * `mode` defaults to `'native'` — the shell is correct before W04 wires the
 * partner's stored mode, and a failed mode fetch fails open rather than hiding
 * a module the partner actually runs.
 *
 * `fullPartnerAccess` is `useFullPartnerAccess()`. It fails closed: left out or
 * not known yet, the tabs that need it stay away.
 */
export function visibleTabs(
  permissions: Permission[] | undefined,
  mode: ServiceManagementMode = 'native',
  fullPartnerAccess?: boolean,
): OrgRecordTab[] {
  const inReach = tabsInMode(mode).filter((tab) => fullPartnerAccess === true || !FULL_PARTNER_TABS.has(tab));
  return permittedTabs(
    inReach.map((id) => ({ id, permission: TAB_PERMISSION[id] })),
    permissions,
  ).map(({ id }) => id);
}
