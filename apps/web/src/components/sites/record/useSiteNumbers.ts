import { useEffect, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import type { SiteRecordSite } from './SiteDevicesTab';

/** The lists of the Overview's strip that the site's summary has no number for. */
export type SiteNumberId = 'siteDeviceTickets' | 'networkMonitoring' | 'printers' | 'networkBaselines' | 'networkChanges' | 'software';

/** A number that is not there is not known yet, or could not be read. */
export type SiteNumbers = Partial<Record<SiteNumberId, number>>;

const lengthOf = (value: unknown): number | undefined => (Array.isArray(value) ? value.length : undefined);
const totalOf = (body: Record<string, unknown>): number | undefined => {
  const total = (body.pagination as { total?: unknown } | null | undefined)?.total;
  return typeof total === 'number' ? total : undefined;
};

/** Each list as its page asks for it on arrival by the strip's link, so the number is that of the rows shown there. */
const READS: Array<{
  id: SiteNumberId;
  grant: 'tickets' | 'devices';
  path: string;
  query: Record<string, string>;
  pick: (body: Record<string, unknown>) => number | undefined;
}> = [
  { id: 'siteDeviceTickets', grant: 'tickets', path: '/tickets', query: { statusGroup: 'open', limit: '1' }, pick: totalOf },
  { id: 'networkMonitoring', grant: 'devices', path: '/monitoring/assets', query: {}, pick: (body) => lengthOf(body.data) },
  // A list that was cut off has more rows than it sent.
  { id: 'printers', grant: 'devices', path: '/monitoring/printers', query: {}, pick: (body) => (body.truncated ? undefined : lengthOf(body.printers)) },
  { id: 'networkBaselines', grant: 'devices', path: '/network/baselines', query: { limit: '1' }, pick: totalOf },
  { id: 'networkChanges', grant: 'devices', path: '/network/changes', query: { acknowledged: 'false', limit: '1' }, pick: totalOf },
  { id: 'software', grant: 'devices', path: '/software-inventory', query: { limit: '1' }, pick: totalOf },
];

/**
 * The numbers of the lists the site's Overview links. Each is read by itself
 * and stands as soon as it is there. One that fails is left out: the tile is
 * then the link it is without a number, never a zero.
 */
export function useSiteNumbers(site: Pick<SiteRecordSite, 'id' | 'orgId'>, may: { tickets: boolean; devices: boolean }): SiteNumbers {
  const { id: siteId, orgId } = site;
  const { tickets, devices } = may;
  const [read, setRead] = useState<{ siteId: string; numbers: SiteNumbers }>({ siteId, numbers: {} });

  useEffect(() => {
    let current = true;
    setRead({ siteId, numbers: {} });
    for (const { id, grant, path, query, pick } of READS) {
      if (!(grant === 'tickets' ? tickets : devices)) continue;
      void (async () => {
        try {
          const res = await fetchWithAuth(`${path}?${new URLSearchParams({ siteId, ...query })}`, { orgIdOverride: orgId });
          if (!res.ok) throw new Error(`${path} ${res.status}`);
          const number = pick(((await res.json()) ?? {}) as Record<string, unknown>);
          if (current && number !== undefined) setRead((prev) => ({ siteId, numbers: { ...prev.numbers, [id]: number } }));
        } catch (err) {
          if (current) console.warn(`[SiteOverviewTab] the number of ${id} could not be read`, err);
        }
      })();
    }
    return () => {
      current = false;
    };
  }, [siteId, orgId, tickets, devices]);

  return read.siteId === siteId ? read.numbers : {};
}
