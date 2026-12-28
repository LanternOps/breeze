import { sumByCurrency } from '@/components/billing/shared/format';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';

/** One organization of `GET /partner/dashboard`, as the page reads it. */
export interface PartnerOrganization {
  id: string;
  name: string;
  deviceCount: number;
  /** Active and acknowledged alerts; only meaningful to a reader with `alerts:read`. */
  alertCount: number;
  /** The average security score, 0 to 100; null without a snapshot. */
  securityScore: number | null;
  /** Per currency, in first-seen order. Empty: no MRR, never zero in an assumed currency. */
  mrrByCurrency: { code: string; amount: number }[];
  /** The security score of each device that has one, by device id. */
  deviceScores: { id: string; securityScore: number }[];
}

type Raw = Record<string, unknown>;

function parseNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The per-currency MRR of either payload shape. The deprecated scalar `mrr` is
 * deliberately not a fallback: it is a hardcoded 0 that would read as a
 * confident "$0" in a currency the organization never used.
 */
function readMrr(org: Raw): PartnerOrganization['mrrByCurrency'] {
  const raw = org.mrrByCurrency ?? (org.billing as Raw | undefined)?.mrrByCurrency;
  if (!Array.isArray(raw)) return [];
  const entries: { amount: number; currencyCode: string }[] = [];
  for (const group of raw as Raw[]) {
    const code = typeof group?.currencyCode === 'string' ? group.currencyCode.trim().toUpperCase() : '';
    const amount = parseNumber(group?.amount);
    if (code && amount !== null) entries.push({ amount, currencyCode: code });
  }
  return sumByCurrency(entries);
}

/** The API calls the security score `compliance`. */
const readScore = (value: Raw): number | null => parseNumber(value.compliance);

export function readPartnerOrganizations(payload: unknown, fallbackName: (index: number) => string): PartnerOrganization[] {
  const data = (payload as Raw | null)?.data ?? payload;
  const list = Array.isArray(data) ? data : (data as Raw | null)?.customers;
  if (!Array.isArray(list)) return [];
  return (list as Raw[]).map((org, index) => {
    const devices = Array.isArray(org.devices) ? (org.devices as Raw[]) : [];
    return {
      id: String(org.id ?? ''),
      name: (typeof org.name === 'string' && org.name.trim()) || fallbackName(index + 1),
      deviceCount: parseNumber(org.deviceCount) ?? devices.length,
      alertCount: parseNumber(org.alertCount) ?? 0,
      securityScore: readScore(org),
      mrrByCurrency: readMrr(org),
      deviceScores: devices.flatMap((device) => {
        const securityScore = readScore(device);
        return securityScore === null ? [] : [{ id: String(device.id), securityScore }];
      }),
    };
  });
}

const SORT_KEYS = ['name', 'devices', 'securityScore'] as const;
export type PartnerSortKey = (typeof SORT_KEYS)[number];

/** Which organizations the page shows, and in which order. */
export interface PartnerView {
  search: string;
  sort: PartnerSortKey;
}
export const DEFAULT_PARTNER_VIEW: PartnerView = { search: '', sort: 'name' };

/** The view in the address: `q` and `sort`, beside the `devices.*` keys of the device list. */
export function readPartnerView(hash: string): PartnerView {
  const { q, sort } = parseHashGrammar(hash, []).params;
  return {
    search: q?.join(',') ?? '',
    sort: SORT_KEYS.find((key) => key === sort?.[0]) ?? DEFAULT_PARTNER_VIEW.sort,
  };
}

export function writePartnerView(hash: string, { search, sort }: PartnerView): string {
  return writeHashKeys(hash, {
    q: search === '' ? null : [search],
    sort: sort === DEFAULT_PARTNER_VIEW.sort ? null : [sort],
  }, []);
}

/** The organizations that match the search, in the chosen order; one without a score goes last. */
export function arrangeOrganizations(organizations: readonly PartnerOrganization[], search: string, sort: PartnerSortKey): PartnerOrganization[] {
  const wanted = search.trim().toLowerCase();
  const byName = (a: PartnerOrganization, b: PartnerOrganization) => a.name.localeCompare(b.name);
  return organizations
    .filter((org) => org.name.toLowerCase().includes(wanted))
    .sort((a, b) => {
      if (sort === 'devices') return b.deviceCount - a.deviceCount || byName(a, b);
      if (sort === 'securityScore' && a.securityScore !== b.securityScore) {
        return (a.securityScore ?? 101) - (b.securityScore ?? 101);
      }
      return byName(a, b);
    });
}
