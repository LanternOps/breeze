import { createContext, useCallback, useContext, useRef, type ReactNode } from "react";
import { useRecordFetch, type RecordFetch } from "@/hooks/useRecordOrg";
import { fetchWithAuth } from "../../../stores/auth";

export type EntityRead = { ok: boolean; status: number; body: any };
/** `again`: do not take the answer that was kept; the new one is kept in its place. */
type ReadEntity = (url: string, options?: { again?: boolean }) => Promise<EntityRead>;

const readWith = async (fetchUrl: RecordFetch, url: string): Promise<EntityRead> => {
  const res = await fetchUrl(url);
  return { ok: res.ok, status: res.status, body: res.ok ? await res.json() : null };
};

const EntityReadsContext = createContext<ReadEntity | null>(null);

/**
 * One tab's reads of lists and stored names. Pickers that ask for the same
 * thing share one request for as long as the tab is open. A read that failed is
 * not kept, so the next picker that opens asks again.
 */
export function EntityReads({ children }: { children: ReactNode }) {
  const reads = useRef(new Map<string, Promise<EntityRead>>());
  const readShared = useRef<ReadEntity>((url, options) => {
    const known = reads.current.get(url);
    if (known && !options?.again) return known;
    const read = readWith(fetchWithAuth, url);
    reads.current.set(url, read);
    // Only this read: a newer one may stand in its place.
    const forget = () => {
      if (reads.current.get(url) === read) reads.current.delete(url);
    };
    read.then((answer) => { if (!answer.ok) forget(); }, forget);
    return read;
  });
  return <EntityReadsContext.Provider value={readShared.current}>{children}</EntityReadsContext.Provider>;
}

/**
 * Reads a url once per tab inside `EntityReads`, and at every call outside of
 * it: on a device record for the organization of the device.
 */
export function useReadEntity(): ReadEntity {
  const fetchForRecord = useRecordFetch();
  const readNow = useCallback<ReadEntity>((url) => readWith(fetchForRecord, url), [fetchForRecord]);
  return useContext(EntityReadsContext) ?? readNow;
}
