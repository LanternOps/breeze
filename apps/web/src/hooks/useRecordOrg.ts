import { createContext, useCallback, useContext, useRef } from 'react';
import { fetchForOrg, type OrgRequestInit } from '@/lib/orgFetch';

/**
 * The organization of the record a part of a page stands on.
 *
 * A device record stays open while the header stands on another organization or
 * on "All organizations". `fetchWithAuth` puts the header's organization into
 * each request, so a part of the record that names none asks for the wrong one.
 * The record says whose it is once, here, and every request below it goes to
 * that organization. Outside of a record there is no value, and the header
 * decides as before.
 */
const RecordOrgContext = createContext<string | undefined>(undefined);

export const RecordOrgProvider = RecordOrgContext.Provider;

/** The organization of the record this part stands on; undefined outside of one. */
export function useRecordOrgId(): string | undefined {
  return useContext(RecordOrgContext) || undefined;
}

export type RecordFetch = (path: string, init?: OrgRequestInit) => Promise<Response>;

/**
 * `fetchWithAuth` for the record this part stands on. One function for the life
 * of the component, so it takes no place in a dependency list; it reads the
 * organization when it is called, also after the device moved to another one.
 */
export function useRecordFetch(): RecordFetch {
  const orgId = useRecordOrgId();
  const current = useRef(orgId);
  current.current = orgId;
  return useCallback((path, init) => fetchForOrg(current.current, path, init), []);
}
