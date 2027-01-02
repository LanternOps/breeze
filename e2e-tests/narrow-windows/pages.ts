import { IN_GERMAN } from './language';
import { COMPOUND, EMAIL, FOUR_WORDS, ID, URL_60, WORD } from './names';

export type PageUnderTest = {
  /** Path and hash, as a person would open it. Also its name in knownTooWide.ts. */
  path: string;
  /** Words that only the page's own answer brings. It is ready once a person can read them all, as text or in a field. */
  shows: string[];
  /** Where the words have to stand, when the page has a frame of its own that can show them too: a record around its tab. */
  within?: string;
  /** Only for an address that leads to another page on purpose: the path where the person ends up. */
  leadsTo?: string;
  /** The sign-in page is opened by nobody yet. */
  signedOut?: true;
  /** The address opens a dialog by itself, so one has to be there to be measured. */
  opensDialog?: true;
};

/** The words of `shows` that come from the page's language or its way to write a number, and not from an answer alone. */
const GERMAN: Record<string, string> = {
  'Manage services': 'Dienste verwalten',
  'revealed the key': 'hat den Schlüssel angezeigt',
  'Key baseline recorded': 'Referenzschlüssel gespeichert',
  '2 legacy rules could not be converted': '2 alte Regeln konnten nicht',
  [`Policy violations: ${COMPOUND}`]: `Richtlinienverstöße: ${COMPOUND}`,
  '87% confidence': '87 % Konfidenz',
  'AI-drafted reply': 'KI-Antwortentwurf',
  'Bank transfer': 'Banküberweisung',
  [`Assign ${WORD}`]: `${WORD} zuweisen`,
  'Custom Fields': 'Benutzerdefinierte Felder',
  'Service failures': 'Dienstausfälle',
  '98.77': '98,77',
  '12.50': '12,50',
  '12,496.14': '12.496,14',
};

const pages = (shows: string[], ...paths: string[]): PageUnderTest[] => paths.map((path) => ({ path, shows }));
/** The panel of this very tab (overflowPanelId in OverflowTabs.tsx), not one that is still open. */
export const panelOf = (name: string): string => `main [role="tabpanel"][id$="-${name}-panel"]`;
const tabs = (record: string, shows: string[], ...names: string[]): PageUnderTest[] =>
  names.map((name) => ({ path: `${record}#${name}`, shows, within: panelOf(name) }));

const device = `/devices/${ID.device}`, organization = `/organizations/${ID.org}`;

const text = `${WORD} ${COMPOUND}`, description = `${text} ${URL_60}`;

/**
 * A page can show a name of its frame while the part that is measured is empty, and the long names
 * stand in many answers. So each entry waits for words that only the answers of its own parts hold.
 * One long name is enough where a single answer fills the page.
 */
const IN_ENGLISH: PageUnderTest[] = [
  ...pages(['Disk is nearly full on the file server', 'Baseline for the harbour office', 'harbour-03', 'Kiosks of the harbour'], '/'),
  ...pages(['harbour-03'], '/devices', '/patches'),
  ...pages(['Kiosks of the harbour', `${WORD} ${URL_60}`], '/devices/groups'),
  ...pages(['harbour-07'], '/devices/unassigned'),
  { path: `/devices/unassigned#${ID.device}`, shows: ['harbour-07', `Assign ${WORD}`], opensDialog: true },
  ...tabs(device, ['Evening restart', 'Service failures', text], 'overview'),
  ...tabs(device, ['NW-64', 'RAID 10'], 'hardware'),
  ...tabs(device, ['12.4.1'], 'software'),
  ...tabs(device, ['KB5099999', text], 'patches'),
  ...tabs(device, [text], 'alerts'),
  ...tabs(device, ['Cellar', 'Kiosks of the harbour', 'Care plan of the harbour', 'W. Europe Standard Time'], 'details'),
  ...tabs(device, ['Northwind Harbour Endpoint Guard', 'revealed the key', 'Key baseline recorded'], 'security'),
  ...tabs(device, ['Nightly cleanup of the file server'], 'scripts'),
  ...tabs(device, ['Evening restart'], 'activities'),
  ...tabs(device, ['sustained high', 'NTFS'], 'performance'),
  ...pages([COMPOUND, WORD], '/organizations'),
  ...tabs(organization, ['Disk is nearly full on the file server', 'Baseline for the harbour office', 'Fire drill at the harbour'], 'overview'),
  ...tabs(organization, ['Harbour office'], 'sites'),
  ...tabs(organization, ['Front desk of the harbour office'], 'contacts'),
  ...tabs(organization, ['harbour-03'], 'devices'),
  ...tabs(organization, ['T-2026-1234569'], 'tickets'),
  ...tabs(organization, ['INV-2026-1234567', 'Q-2026-1234568', '12.50', 'Frame agreement of the harbour'], 'billing'),
  ...tabs(organization, ['Yearly restore rehearsal'], 'service'),
  ...tabs(organization, ['Runbook for the harbour office'], 'documents'),
  ...tabs(organization, ['PR.AA-03', 'Rehearsed twice a year', `${WORD}?`, 'Insurance office of the harbour'], 'trust'),
  ...tabs(organization, ['Harbour office administrator'], 'users'),
  ...tabs(organization, ['Baseline for the harbour office'], 'activity'),
  ...pages(['Harbour office'], '/sites'),
  ...pages(['Disk is nearly full on the file server'], '/alerts'),
  ...pages(['T-2026-001284', `${COMPOUND} ${COMPOUND}`, '98.77'], `/alerts/${ID.alert}`),
  ...pages(['Free space on the file server', '2 legacy rules could not be converted', 'Old check of the memory', `Policy violations: ${COMPOUND}`], '/alerts/monitors'),
  ...pages(['Night shift at the harbour', 'Rota of the harbour', 'Weekend watch of the harbour'], '/alerts/delivery'),
  ...pages(['T-2026-1234569'], '/tickets'),
  ...pages([`${WORD}${COMPOUND}.pdf`, '87% confidence', 'AI-drafted reply'], `/tickets/${ID.ticket}`),
  // Its long names stand in closed lists. What can be read is the organization that is chosen.
  ...pages([FOUR_WORDS], '/tickets/new'),
  ...pages(['T-2026-1234567'], '/timesheet'),
  ...pages(['INV-2026-1234567'], '/billing/invoices'),
  ...pages(['T-2026-1234567', 'Bank transfer'], `/billing/invoices/${ID.invoice}`),
  ...pages(['Q-2026-1234568'], '/billing/quotes'),
  ...pages(['12,496.14', EMAIL], `/billing/quotes/${ID.quote}`),
  ...pages(['12.50'], '/contracts'),
  ...pages([description], '/scripts', '/jobs', '/security', '/integrations'),
  ...pages(['Relay of the harbour office', 'HTTP 500'], '/integrations#webhooks'),
  ...pages([WORD], '/configuration-policies'),
  ...pages([`${WORD},${COMPOUND}`], `/scripts/${ID.script}`),
  ...pages(['flow-3'], '/flows'),
  ...pages(['12.4.1'], '/software-inventory'),
  ...pages(['Restart the computer tonight', 'Computers of the night shift'], `/configuration-policies/${ID.policy}`),
  ...pages(['was refused', 'Cove'], '/backup'),
  ...pages(['harbour-05', 'harbour-06', 'harbour-08'], '/security/scans'),
  ...pages([`Delete ${COMPOUND}`], '/approvals'),
  ...pages(['harbour-setup.exe', 'Manage services'], '/pam#requests'),
  // No answer fills this one.
  ...pages(['Custom Fields'], '/settings'),
  ...pages([description], '/settings/roles'),
  ...pages(['devices:read'], '/settings/api-keys'),
  ...pages([WORD], '/settings/enrollment-keys', '/settings/ticketing'),
  ...pages(['help@example.com'], '/settings/users'),
  ...pages(['asset_owner'], '/settings/custom-fields'),
  ...pages(['SVC-1'], '/settings/catalog'),
  // The head names the partner. The form is filled in with the address.
  ...pages([URL_60], '/settings/partner'),
  ...tabs('/settings/billing', [COMPOUND], 'documents'),
  ...pages(['support_address'], '/settings/variables'),
  { path: '/profile', shows: ['Key of the harbour office', 'Sign-in of the harbour office'], leadsTo: '/settings/profile' },
  { path: '/login', shows: [COMPOUND], signedOut: true },
];

export const PAGES: PageUnderTest[] = !IN_GERMAN ? IN_ENGLISH
  : IN_ENGLISH.map((page) => ({ ...page, shows: page.shows.map((words) => GERMAN[words] ?? words) }));
