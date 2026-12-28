import { asList } from '@/lib/asList';
import { fetchWithAuth } from '../../../stores/auth';

export type SoftwareVersionOption = {
  id: string;
  version: string;
  isLatest: boolean;
};
/** One row of GET /software/catalog/:id/install-methods. */
export type InstallMethodOption = {
  id: string;
  platform: string;
  kind: string;
  packageId: string;
  enabled: boolean;
};
export type SoftwareOption = {
  id: string;
  name: string;
  vendor: string;
  versions: SoftwareVersionOption[];
  /** winget/Homebrew methods linked to this catalog item (Task 2 route). */
  installMethods: InstallMethodOption[];
  category: string;
  /** Null for a partner-owned package; a fleet deployment takes only those (#13183). */
  orgId: string | null;
  /**
   * The versions, or the install methods of a package without versions, could
   * not be read: what can be deployed is unknown, so nothing is offered.
   */
  readFailed?: boolean;
};
function normalizeVersion(
  raw: Record<string, unknown>,
  index: number,
): SoftwareVersionOption {
  return {
    id: String(raw.id ?? `version-${index}`),
    version: String(raw.version ?? raw.name ?? ""),
    isLatest: Boolean(raw.isLatest ?? raw.is_latest ?? false),
  };
}
function normalizeInstallMethod(
  raw: Record<string, unknown>,
  index: number,
): InstallMethodOption {
  return {
    id: String(raw.id ?? `method-${index}`),
    platform: String(raw.platform ?? ""),
    kind: String(raw.kind ?? ""),
    packageId: String(raw.packageId ?? raw.package_id ?? ""),
    // Rows are enabled by default server-side; only an explicit false disables.
    enabled: raw.enabled !== false,
  };
}
function normalizeSoftware(
  raw: Record<string, unknown>,
  versions: SoftwareVersionOption[],
  installMethods: InstallMethodOption[],
  index: number,
): SoftwareOption {
  return {
    id: String(raw.id ?? `sw-${index}`),
    name: String(raw.name ?? raw.softwareName ?? "Unknown"),
    vendor: String(raw.vendor ?? raw.publisher ?? ""),
    versions,
    installMethods,
    category: String(raw.category ?? raw.type ?? "Software"),
    orgId: typeof raw.orgId === "string" && raw.orgId ? raw.orgId : null,
  };
}
/** The list under one address of a package; throws when it cannot be read. */
async function readListOf<T>(path: string, key: string, normalize: (raw: Record<string, unknown>, index: number) => T): Promise<T[]> {
  const response = await fetchWithAuth(path);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  const rows = asList(await response.json(), key);
  return Array.isArray(rows) ? rows.map((row, index) => normalize(row as Record<string, unknown>, index)) : [];
}

/** How many packages the list has in all pages; null when the answer does not say. */
export function totalOf(payload: unknown): number | null {
  const total = (payload as { pagination?: { total?: unknown } } | null)?.pagination?.total;
  return typeof total === 'number' ? total : null;
}

/**
 * Catalog rows with what can be deployed of each. Versions and package-manager
 * install methods are read in parallel: a manager-linked item has zero versions
 * but is still deployable.
 */
export async function readPackageOptions(rows: unknown[]): Promise<SoftwareOption[]> {
  return Promise.all(
    rows.map(async (value, index) => {
      const row = value as Record<string, unknown>;
      const id = String(row.id ?? '');
      const [versions, methods] = await Promise.allSettled([
        id ? readListOf(`/software/catalog/${id}/versions`, 'versions', normalizeVersion) : [],
        id ? readListOf(`/software/catalog/${id}/install-methods`, 'installMethods', normalizeInstallMethod) : [],
      ]);
      const item = normalizeSoftware(
        row,
        versions.status === 'fulfilled' ? versions.value.filter((version) => version.version) : [],
        methods.status === 'fulfilled' ? methods.value.filter((method) => method.kind && method.packageId) : [],
        index,
      );
      const readFailed =
        versions.status === 'rejected' || (item.versions.length === 0 && methods.status === 'rejected');
      return readFailed ? { ...item, readFailed } : item;
    }),
  );
}
