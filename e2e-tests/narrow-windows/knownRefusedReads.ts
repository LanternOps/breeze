import type { Fault } from './judge';
import { ID } from './names';
import { PAGES } from './pages';
import type { Way } from './refusingServer';

/**
 * What the refused-read guard finds today and does not fail for. The list is exact: a page that is repaired, or
 * asks no more, has to leave it, and the spec names the line. Two kinds of lines:
 * - SILENT: nobody sees that the read failed, and nobody has to. Each with its reason.
 * - TO_DO: a fault of the page. Correct the page and take the line out. Never add one for a new fault.
 */
export type KnownRead = { read: string; fault: Fault; on: readonly string[]; ways: readonly Way[]; why: string };

const ALL: readonly Way[] = ['500', 'html', '403', 'hang'];
const device = (tab: string) => `/devices/${ID.device}#${tab}`;
const organization = (tab: string) => `/organizations/${ID.org}#${tab}`;
const startingWith = (start: string) => PAGES.map(({ path }) => path).filter((path) => path.startsWith(start));
const TABS_OF_DEVICE = startingWith(`/devices/${ID.device}#`), TABS_OF_ORGANIZATION = startingWith(`/organizations/${ID.org}#`);
const TICKET = `/tickets/${ID.ticket}`, QUOTE = `/billing/quotes/${ID.quote}`, ALERT = `/alerts/${ID.alert}`, INVOICE = `/billing/invoices/${ID.invoice}`, POLICY = `/configuration-policies/${ID.policy}`;

const silent = (read: string, on: KnownRead['on'], why: string): KnownRead => ({ read, fault: 'silent', on, ways: ALL, why });

const SILENT: readonly KnownRead[] = [
  // The frame, on `/`.
  silent('GET /config/preview-features', ['/'], 'previews that are switched on for a few: without the answer nothing of them is offered'),
  silent('GET /extensions/registry', ['/'], 'no extension adds an entry to the menu here'),
  silent('GET /orgs/organizations/:id/effective-settings', ['/'], 'nothing of it can be read on this page'),
  silent('GET /partner/me', ['/'], 'it only leads to another page, for a partner that is not active'),
  silent('GET /time-entries/running', ['/'], 'the top bar shows a timer only while one runs, and none runs here'),
  // Many pages.
  silent('GET /config/ml-feature-flags', [...TABS_OF_DEVICE, '/alerts', '/alerts/delivery', '/alerts/monitors', ALERT], 'without an answer every flag counts as on, as it is here'),
  silent('GET /devices/query/fields', ['/devices', '/devices/groups', '/patches', organization('devices')], 'more facts for the closed menus of columns and filters; the list stands without them'),
  silent('GET /filters', ['/devices', '/patches', '/alerts', organization('devices')], 'saved filters from before the device groups, in a closed menu: any failure hides them on purpose (useMenuGroups.ts)'),
  silent('GET /partner/me/entitlements', [...TABS_OF_DEVICE, ...TABS_OF_ORGANIZATION, INVOICE, QUOTE, TICKET], 'a feature is shown locked only by an answer that says so (useEntitlement.ts)'),
  silent('GET /users/me', [
    ...PAGES.map(({ path }) => path).filter((path) => ['/patches', '/devices', '/sites', '/alerts/monitors', '/billing/quotes', '/billing/invoices', '/scripts', '/contracts', '/jobs', '/flows', '/software-inventory', '/backup'].includes(path)),
    '/devices/unassigned', `/devices/unassigned#${ID.device}`, device('patches'), device('scripts'), '/integrations#webhooks',
    ...['sites', 'devices', 'billing', 'service', 'documents', 'trust', 'users'].map(organization),
    ...['enrollment-keys', 'roles', 'api-keys', 'users', 'custom-fields', 'catalog', 'variables'].map((name) => `/settings/${name}`),
  ], 'it refreshes the permissions that the browser keeps from the last visit, and those go on'),
  silent('GET /custom-fields', ['/devices', '/devices/groups', '/patches', organization('devices')], 'more choices for the closed menus of columns and filters'),
  silent('GET /device-groups', ['/patches', '/alerts', QUOTE], 'choices of a closed filter, or of a line of the quote that is not open'),
  silent('GET /orgs/sites', ['/devices/groups', '/alerts', QUOTE], 'choices of a closed filter, or of a line of the quote that is not open'),
  silent('GET /ticket-categories', ['/tickets', organization('tickets')], 'choices of a closed filter; without them the filter is not offered (TicketsPage.tsx)'),
  silent('GET /users', ['/tickets', organization('tickets'), organization('activity')], 'choices of a closed filter; without them the filter is not offered (TicketsPage.tsx)'),
  silent('GET /agent-versions/effective', [organization('devices')], 'it only colours the version, in a column that is not shown here'),
  { ...silent('GET /agent-versions/effective', ['/devices'], 'it only colours the version of the agent (DevicesPage.tsx)'), ways: ['500', 'html', '403'] },
  // A device.
  silent('GET /backup/jobs', TABS_OF_DEVICE, 'a badge while a backup runs; quiet by design (DeviceBackupActivityBadge.tsx)'),
  silent('GET /devices/:id/reinstall-candidates', [...TABS_OF_DEVICE, `/devices/unassigned#${ID.device}`], 'an extra choice on parts that work without it (useReinstallCandidates.ts)'),
  silent('GET /remote/devices/:id/active-sessions', TABS_OF_DEVICE, 'a banner while somebody else is connected; it asks again each minute'),
  silent('GET /devices/:id/oem-updates/status', TABS_OF_DEVICE.filter((path) => path !== device('patches')), 'the tab Patches shows it and says when it failed'),
  silent('GET /devices/:id/commands?status=pending', [device('software')], 'it marks removals that are under way after a reload; the list itself stands'),
  silent('GET /devices/:id/commands?status=sent', [device('software')], 'it marks removals that are under way after a reload; the list itself stands'),
  silent('GET /devices/:id/commands?status=sent', [device('overview')], 'commands that run now, an extra in the notice of those that wait (DeviceQueuedActions.tsx)'),
  { ...silent('GET /discovery/assets', TABS_OF_DEVICE, 'a person without the permission is not told about linked network devices'), ways: ['403'] },
  // An alert, a script, a policy, approvals.
  silent('GET /remediation-suggestions/memory', [ALERT], 'an extra under the suggested fixes; the list of them stands (RemediationSuggestionsPanel.tsx)'),
  silent('GET /remediation-suggestions/research', [ALERT], 'an extra under the suggested fixes; the list of them stands (RemediationSuggestionsPanel.tsx)'),
  silent('GET /configuration-policies/:id/features', [POLICY], 'the answer of the policy holds the same and is already on the page (ConfigPolicyDetailPage.tsx)'),
  silent('GET /authenticator/policy', ['/approvals'], 'a notice that stands only while a rule is near or active'),
  // Tickets.
  silent('GET /billing-profiles/work-types', [TICKET], 'choices of the time section, which is closed'),
  silent('GET /tickets/:id/invoices', [TICKET], 'a closed section, which says it once it is open'),
  { ...silent('GET /tickets/:id/time-entries', [TICKET], 'a closed section, which says it once it is open'), ways: ['500', 'html', 'hang'] },
  silent('GET /tickets/stats', [TICKET], 'counts of the list, which is behind the open ticket'),
  silent('GET /ticket-config/email-inbound', [TICKET], 'the review tab of the list, which is behind the open ticket'),
  silent('GET /tickets/:id/ai-proposal', [TICKET], 'a card that stands only when there is a proposal; what stands already stays (useTicketAiAssist.ts)'),
  silent('GET /devices/options', ['/tickets/new'], 'choices of a closed list'),
  // Billing and organizations.
  silent('GET /accounting/providers', ['/billing/invoices', organization('billing')], 'the button that sends an invoice to the accounting stands only for a provider that is known (accountingProviders.ts)'),
  silent('GET /billing/reporting-totals?groups=EUR:1234567.89', [TICKET], 'the sum in one currency, in a closed section'),
  silent('GET /billing/reporting-totals?groups=EUR:9876543.21', [TICKET], 'the sum in one currency, in a closed section'),
  silent('GET /catalog/distributors/pax8/status', [QUOTE], 'a search for products that is not open'),
  silent('GET /catalog/distributors/td-synnex-ec/status', [QUOTE], 'a search for products that is not open'),
  silent('GET /quotes/:id/device-set-estimate', [QUOTE], 'a line of the quote that is not open, which says it (QuoteLineRows.tsx)'),
  silent('GET /contracts', [organization('service')], 'choices of a form that is not open, which says it (useContractOptions.ts)'),
  // Settings.
  silent('GET /orgs/sites?', ['/sites'], 'asked before the organization is known; the read for the organization takes its place (useSiteCrud.ts)'),
  silent('GET /connection-health/incidents?status=recent', ['/integrations#webhooks'], 'incidents that are over already; the open ones are a read of their own (useConnectionHealth.ts)'),
  silent('GET /orgs/partners/me/ip-allowlist/status', ['/settings/partner'], 'another tab shows it and warns (usePartnersMeUnit.ts)'),
  silent('GET /orgs/partners/me/settings-inheritance', ['/settings/partner'], 'how many organizations differ, beside fields that stand without it'),
  silent('GET /users/roles', ['/settings/users'], 'choices of a dialog that is not open'),
];

const toDo = (fault: Fault, ways: readonly Way[], on: readonly string[], read: string, why: string): KnownRead => ({ read, fault, on, ways, why: `to do: ${why}` });
const NO_LIMIT = 'the read has a signal of its own and no time limit, withRequestLimit ends it';
const OWN_WORDS = 'the message of the error is shown, the page has to say its own sentence';

const TO_DO: readonly KnownRead[] = [
  ...['GET /orgs', 'GET /orgs/sites', 'GET /device-groups', 'GET /agent-versions/effective'].flatMap((read) => [
    toDo('loads for ever', ['hang'], ['/devices'], read, `DevicesPage.tsx, the whole list waits for it; ${NO_LIMIT}`),
    toDo('blank', ['hang'], ['/devices'], read, 'DevicesPage.tsx, the same'),
  ]),
  ...['GET /orgs/sites', 'GET /device-groups'].map((read) => toDo('silent', ['hang'], [organization('devices')], read, `DevicesPage.tsx; ${NO_LIMIT}`)),
  toDo('loads for ever', ['hang'], [device('overview')], 'GET /devices/:id/events', `DeviceActivityFeed.tsx; ${NO_LIMIT}`),
  toDo('loads for ever', ['hang'], [device('hardware')], 'GET /devices/:id/hardware-health', `hardware/StorageHealthSection.tsx; ${NO_LIMIT}`),
  toDo('loads for ever', ['hang'], [device('details')], 'GET /devices/:id/groups', `DeviceGroupsCard.tsx; ${NO_LIMIT}`),
  toDo('loads for ever', ['hang'], [device('details')], 'GET /devices/:id/time-status', `time/DeviceTimeSection.tsx; ${NO_LIMIT}`),
  toDo('loads for ever', ['hang'], [device('security')], 'GET /security/encryption/devices/:id/recovery-keys', `RecoveryKeysPanel.tsx; ${NO_LIMIT}`),
  toDo('Request failed (', ['500'], [organization('service')], 'GET /orgs/:id/deliverables', 'OrgServiceTab.tsx, failureFrom; a ReadFailed with its own sentence'),
  toDo('Request failed (', ['500'], [organization('overview')], 'GET /orgs/:id/key-dates', 'OrgKeyDatesCard.tsx, load; a ReadFailed with its own sentence'),
  ...([
    ['GET /device-groups', ['/devices/groups'], 'DeviceGroupsPage.tsx'],
    ['GET /devices/:id/hardware', [device('hardware')], 'DeviceHardwareInventory.tsx'],
    ['GET /devices/:id/patches', [device('patches')], 'DevicePatchStatusTab.tsx'],
    ['GET /devices/:id/software', [device('software')], 'DeviceSoftwareInventory.tsx'],
    ['GET /monitor-definitions', ['/alerts/monitors'], 'MonitorsListPage.tsx'],
    ['GET /pre-assignment/devices', ['/devices/unassigned', `/devices/unassigned#${ID.device}`], 'UnassignedDevicesPage.tsx'],
    ['GET /reliability/:id', [device('overview')], 'DeviceReliabilityPanel.tsx'],
    ['GET /remediation-suggestions', [ALERT], 'RemediationSuggestionsPanel.tsx'],
    ['GET /roles', ['/settings/roles'], 'RolesPage.tsx'],
    ['GET /users', ['/settings/users'], 'UsersPage.tsx'],
    ['GET /webhooks', ['/integrations#webhooks'], 'WebhooksPage.tsx'],
    ['GET /orgs/organizations', ['/organizations'], 'OrganizationsBoardPage.tsx'],
    ['GET /auth/passkeys', ['/profile'], 'ProfilePage.tsx'],
  ] as const).flatMap(([read, on, file]) => [
    toDo('Unexpected token', ['html'], on, read, `${file}; ${OWN_WORDS}`),
    toDo('timed out after', ['hang'], on, read, `${file}; ${OWN_WORDS}`),
  ]),
  toDo('timed out after', ['hang'], ['/settings/partner'], 'GET /orgs/partners/me', `usePartnersMeUnit.ts; ${OWN_WORDS}`),
  ...([
    ['GET /devices/:id/patches/history', [device('patches')], 'shared/list/useListData.ts'],
    ['GET /contracts', ['/contracts', organization('billing')], 'shared/list/useListData.ts'],
    ['GET /invoices', ['/billing/invoices', organization('billing')], 'shared/list/useListData.ts'],
    ['GET /quotes', ['/billing/quotes', organization('billing')], 'shared/list/useListData.ts'],
    ['GET /enrollment-keys', ['/settings/enrollment-keys'], 'shared/list/useListData.ts'],
  ] as const).map(([read, on, file]) => toDo('Unexpected token', ['html'], on, read, `${file}; ${OWN_WORDS}`)),
  { ...silent('GET /orgs/organizations/:id/portal-access-requests', [organization('contacts')], ''), why: 'to do: contactPortalAccess.ts, a contact who asked for access looks like one who did not' },
];

export const KNOWN_REFUSED_READS: readonly KnownRead[] = [...SILENT, ...TO_DO];
