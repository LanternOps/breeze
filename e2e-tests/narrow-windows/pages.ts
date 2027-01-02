import { COMPOUND, ID, WORD } from './names';

export type PageUnderTest = {
  /** Path and hash, as a person would open it. Also its name in knownTooWide.ts. */
  path: string;
  /** Words that only the page's own answer brings. It is ready once a person can read them all, as text or in a field. */
  shows: string[];
  /** The sign-in page is opened by nobody yet. */
  signedOut?: true;
  /** The address opens a dialog by itself, so one has to be there to be measured. */
  opensDialog?: true;
};

const pages = (shows: string[], ...paths: string[]): PageUnderTest[] => paths.map((path) => ({ path, shows }));
const tabs = (record: string, shows: string[], ...names: string[]) => pages(shows, ...names.map((name) => `${record}#${name}`));

const device = `/devices/${ID.device}`, organization = `/organizations/${ID.org}`;

export const PAGES: PageUnderTest[] = [
  ...pages([WORD], '/', '/devices', '/devices/groups', '/devices/unassigned'),
  { path: `/devices/unassigned#${ID.device}`, shows: [WORD], opensDialog: true },
  // The head of a record shows its long name at once, so each tab names something of its own.
  ...tabs(device, ['Evening restart'], 'overview'),
  ...tabs(device, ['NW-64'], 'hardware'),
  ...tabs(device, ['12.4.1'], 'software'),
  ...tabs(device, [`${WORD} ${COMPOUND}`], 'patches', 'alerts'),
  ...tabs(device, ['Cellar'], 'details'),
  ...tabs(device, ['BitLocker'], 'security'),
  ...tabs(device, ['Nightly cleanup of the file server'], 'scripts'),
  ...tabs(device, ['Evening restart'], 'activities'),
  ...tabs(device, ['sustained high'], 'performance'),
  ...pages([COMPOUND], '/organizations'),
  ...tabs(organization, [COMPOUND], 'overview', 'sites'),
  ...tabs(organization, ['Front desk of the harbour office'], 'contacts'),
  ...tabs(organization, [WORD], 'devices', 'tickets', 'billing'),
  ...tabs(organization, ['Yearly restore rehearsal'], 'service'),
  ...tabs(organization, ['Runbook for the harbour office'], 'documents'),
  ...tabs(organization, ['PR.AA-03'], 'trust'),
  ...tabs(organization, ['Harbour office administrator'], 'users'),
  ...tabs(organization, ['Baseline for the harbour office'], 'activity'),
  ...pages([WORD], '/sites', '/alerts', '/alerts/monitors', '/alerts/delivery'),
  ...pages(['T-2026-001284'], `/alerts/${ID.alert}`),
  ...pages([WORD], '/tickets', `/tickets/${ID.ticket}`, '/timesheet'),
  // Its long names stand in closed lists; this sentence comes with the contacts of the organization.
  ...pages(['organization contacts are listed'], '/tickets/new'),
  ...pages([WORD], '/billing/invoices', `/billing/invoices/${ID.invoice}`, '/billing/quotes', `/billing/quotes/${ID.quote}`, '/contracts'),
  ...pages([WORD], '/scripts', `/scripts/${ID.script}`, '/flows', '/jobs', '/patches', '/software-inventory'),
  ...pages([WORD], '/configuration-policies', '/backup', '/security', '/security/scans', '/approvals', '/integrations'),
  ...pages([WORD, COMPOUND], `/configuration-policies/${ID.policy}`),
  ...pages(['Custom Fields'], '/settings'),
  ...pages([WORD], '/settings/users', '/settings/roles', '/settings/api-keys', '/settings/enrollment-keys', '/settings/custom-fields', '/settings/catalog', '/settings/ticketing'),
  ...pages([COMPOUND], '/settings/partner', '/settings/billing#documents'),
  ...pages(['support_address'], '/settings/variables'),
  ...pages([WORD], '/profile'),
  { path: '/login', shows: [COMPOUND], signedOut: true },
];
