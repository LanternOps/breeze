import { useEffect, useRef, useState } from "react";
import { fetchAllSoftware } from "@/lib/softwareFetch";
import type { CatalogOption } from "./PolicyForm";

/** Who owns a policy: one organization, or the partner (a policy of all organizations). */
export type PolicyOwner = { orgId: string } | "partner";

export type PolicyCatalog = { items: CatalogOption[]; truncated: boolean; unavailable: boolean; loading: boolean };
const NONE: PolicyCatalog = { items: [], truncated: false, unavailable: false, loading: false };
const LOADING: PolicyCatalog = { ...NONE, loading: true };
const UNAVAILABLE: PolicyCatalog = { ...NONE, unavailable: true };

/**
 * The packages that a policy of `owner` can install (#5509): those of its own
 * organization and those of all organizations; for a policy of all
 * organizations only the latter, since a package of one organization installs
 * nothing in the others. Null reads nothing: no form is open.
 *
 * The packages of an owner are read once and kept until `version` changes. For
 * a policy of all organizations they are read as `anyOrgId` has them, which
 * leaves out the packages of every other organization.
 */
export function usePolicyCatalog(owner: PolicyOwner | null, anyOrgId: string | null, version: number): PolicyCatalog {
  const kept = useRef<{ version: number; byOwner: Map<string, PolicyCatalog> }>({ version, byOwner: new Map() });
  const key = owner === null ? null : owner === "partner" ? "partner" : owner.orgId;
  const [read, setRead] = useState<{ key: string; catalog: PolicyCatalog } | null>(null);

  useEffect(() => {
    if (kept.current.version !== version) kept.current = { version, byOwner: new Map() };
    if (key === null) return undefined;
    const { byOwner } = kept.current;
    const known = byOwner.get(key);
    if (known) {
      setRead({ key, catalog: known });
      return undefined;
    }
    setRead(null);
    const controller = new AbortController();
    fetchAllSoftware({ orgId: key === "partner" ? anyOrgId : key, signal: controller.signal }).then(
      ({ data, truncated }) => {
        const items = data
          .filter((item) => key !== "partner" || !item.orgId)
          .map((item) => ({
            id: String(item.id ?? ""),
            name: String(item.name ?? ""),
            vendor: item.vendor ? String(item.vendor) : undefined,
          }))
          .filter((item) => item.id.length > 0);
        if (controller.signal.aborted) return;
        const catalog = { ...NONE, items, truncated };
        byOwner.set(key, catalog);
        setRead({ key, catalog });
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        console.warn("[usePolicyCatalog] Failed to load software catalog for policy linking:", err);
        setRead({ key, catalog: UNAVAILABLE });
      },
    );
    return () => controller.abort();
    // `anyOrgId` only says how the shared packages are read, not which they are.
  }, [key, version]);

  if (key === null) return NONE;
  return read?.key === key ? read.catalog : LOADING;
}
