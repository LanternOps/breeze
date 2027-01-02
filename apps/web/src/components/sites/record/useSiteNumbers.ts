import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '@/stores/auth';
import type { SiteRecordSite } from './SiteDevicesTab';

/** The lists of the Overview's strip that the site's summary has no number for. */
export type SiteNumberId = 'siteDeviceTickets' | 'networkMonitoring' | 'printers' | 'networkBaselines' | 'networkChanges' | 'software';

/** What is known of each number. One in neither is being read, or is not the person's to have. */
export interface SiteNumbers {
  numbers: Partial<Record<SiteNumberId, number>>;
  /** The read failed: `retry` reads that one again. */
  failed: Partial<Record<SiteNumberId, true>>;
}
const NOTHING_KNOWN: SiteNumbers = { numbers: {}, failed: {} };

const lengthOf = (value: unknown): number | undefined => (Array.isArray(value) ? value.length : undefined);
const totalOf = (body: Record<string, unknown>): number | undefined => {
  const total = (body.pagination as { total?: unknown } | null | undefined)?.total;
  return typeof total === 'number' ? total : undefined;
};
/** The assets the Network page opens on: those with active or paused monitoring. */
const monitoredOf = (body: Record<string, unknown>): number | undefined => {
  const configured = (body.data as { monitoring?: { configured?: unknown } | null } | null | undefined)?.monitoring?.configured;
  return typeof configured === 'number' ? configured : undefined;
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
  { id: 'networkMonitoring', grant: 'devices', path: '/network/assets/summary', query: {}, pick: monitoredOf },
  // A list that was cut off has more rows than it sent.
  { id: 'printers', grant: 'devices', path: '/monitoring/printers', query: {}, pick: (body) => (body.truncated ? undefined : lengthOf(body.printers)) },
  { id: 'networkBaselines', grant: 'devices', path: '/network/baselines', query: { limit: '1' }, pick: totalOf },
  { id: 'networkChanges', grant: 'devices', path: '/network/changes', query: { acknowledged: 'false', limit: '1' }, pick: totalOf },
  { id: 'software', grant: 'devices', path: '/software-inventory', query: { limit: '1' }, pick: totalOf },
];

/**
 * The numbers of the lists the site's Overview links. Each is read by itself
 * and stands as soon as it is there. A read that fails (no answer, or a fault
 * of the server) is named in `failed`; one that is refused, or an answer that
 * holds no number, leaves the tile a link without one. Never a zero.
 */
export function useSiteNumbers(
  site: Pick<SiteRecordSite, 'id' | 'orgId'>,
  may: { tickets: boolean; devices: boolean },
): SiteNumbers & { retry: (id: SiteNumberId) => void } {
  const { id: siteId, orgId } = site;
  const { tickets, devices } = may;
  const [read, setRead] = useState<{ siteId: string } & SiteNumbers>({ siteId, ...NOTHING_KNOWN });
  // Counts up with every site: an answer to an earlier one, a retry's too, changes nothing.
  const generation = useRef(0);

  const readOne = useCallback(
    async ({ id, path, query, pick }: (typeof READS)[number]) => {
      const mine = generation.current;
      const fail = () => setRead((prev) => ({ ...prev, failed: { ...prev.failed, [id]: true } }));
      try {
        const res = await fetchWithAuth(`${path}?${new URLSearchParams({ siteId, ...query })}`, { orgIdOverride: orgId });
        const number = res.ok ? pick(((await res.json()) ?? {}) as Record<string, unknown>) : undefined;
        if (mine !== generation.current) return;
        if (number !== undefined) setRead((prev) => ({ ...prev, numbers: { ...prev.numbers, [id]: number } }));
        if (res.ok) return;
        console.warn(`[SiteOverviewTab] the number of ${id} could not be read: ${res.status}`);
        if (res.status >= 500) fail();
      } catch (err) {
        if (mine !== generation.current) return;
        console.warn(`[SiteOverviewTab] the number of ${id} could not be read`, err);
        fail();
      }
    },
    [siteId, orgId],
  );

  useEffect(() => {
    generation.current += 1;
    setRead({ siteId, ...NOTHING_KNOWN });
    for (const entry of READS) {
      if (entry.grant === 'tickets' ? tickets : devices) void readOne(entry);
    }
    return () => {
      generation.current += 1;
    };
  }, [siteId, readOne, tickets, devices]);

  const retry = useCallback(
    (id: SiteNumberId) => {
      const entry = READS.find((r) => r.id === id);
      if (!entry) return;
      setRead(({ failed: { [id]: _again, ...failed }, ...prev }) => ({ ...prev, failed }));
      void readOne(entry);
    },
    [readOne],
  );

  const { numbers, failed } = read.siteId === siteId ? read : NOTHING_KNOWN;
  return { numbers, failed, retry };
}
