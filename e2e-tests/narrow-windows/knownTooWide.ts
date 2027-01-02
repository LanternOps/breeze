import { ID } from './names';

/**
 * Pages that are too wide today. This list only ever gets shorter: correct the page, then take
 * its line out (the spec says so as soon as the page fits). Never add a line, or a pixel, for a
 * page that became too wide.
 */
export type Known = {
  path: string;
  /** Width of the window. */
  width: number;
  /** Pixels of the page beyond the right edge. */
  px?: number;
  /** Pixels of the open dialog beyond it. */
  dialog?: number;
  /** The title or the first button is cut off as well. */
  headCut?: true;
};

const at = (width: number, pages: Record<string, number | Omit<Known, 'path' | 'width'>>): Known[] =>
  Object.entries(pages).map(([path, px]) => ({ path, width, ...(typeof px === 'number' ? { px } : px) }));

export const KNOWN_TOO_WIDE: readonly Known[] = [
  ...at(360, {
    [`/alerts/${ID.alert}`]: 217,
    '/alerts/delivery': 260,
    '/alerts/monitors': 123,
    '/backup': 186,
    '/billing/invoices': 78,
    [`/billing/invoices/${ID.invoice}`]: 139,
    [`/billing/quotes/${ID.quote}`]: 311,
    '/configuration-policies': 135,
    [`/configuration-policies/${ID.policy}`]: 292,
    [`/devices/${ID.device}#activities`]: 21,
    [`/devices/${ID.device}#details`]: 160,
    [`/devices/${ID.device}#hardware`]: 148,
    [`/devices/${ID.device}#patches`]: 18,
    [`/devices/${ID.device}#security`]: 108,
    '/devices/groups': 77,
    [`/devices/unassigned#${ID.device}`]: { dialog: 133 },
    '/integrations': 98,
    '/login': { px: 119, headCut: true },
    '/organizations': 85,
    [`/organizations/${ID.org}#billing`]: 95,
    [`/organizations/${ID.org}#overview`]: 58,
    [`/organizations/${ID.org}#tickets`]: 26,
    [`/organizations/${ID.org}#trust`]: 135,
    '/profile': 219,
    [`/scripts/${ID.script}`]: { px: 105, headCut: true },
    '/security': 214,
    '/security/scans': 225,
    '/settings/billing#documents': 25,
    '/settings/partner': 110,
    '/settings/ticketing': 186,
    '/software-inventory': 146,
    '/tickets': 67,
    [`/tickets/${ID.ticket}`]: 391,
  }),
  ...at(1280, {
    '/backup': 108,
    [`/billing/invoices/${ID.invoice}`]: 142,
    [`/organizations/${ID.org}#overview`]: 63,
    '/security': 32,
    [`/tickets/${ID.ticket}`]: 103,
  }),
];
