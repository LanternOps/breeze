import { asList } from '@/lib/asList';
import { osForInstaller } from '@/lib/installerPackageHints';
import { fetchWithAuth } from '../../../stores/auth';

export type SoftwareVersionOption = {
  id: string;
  version: string;
  isLatest: boolean;
  /** The systems the version is for; empty when it does not say. */
  supportedOs: string[];
  fileType: string | null;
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
    supportedOs: Array.isArray(raw.supportedOs)
      ? raw.supportedOs.filter((os): os is string => typeof os === "string").map((os) => os.toLowerCase())
      : [],
    fileType: typeof raw.fileType === "string" ? raw.fileType : null,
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
/** A catalog read, in the named organization instead of the header's when there is one. */
export function readCatalog(path: string, orgId?: string, signal?: AbortSignal): Promise<Response> {
  if (orgId) return fetchWithAuth(path, { signal, orgIdOverride: orgId });
  return signal ? fetchWithAuth(path, { signal }) : fetchWithAuth(path);
}
/** The list under one address of a package; throws when it cannot be read. */
async function readListOf<T>(
  path: string,
  key: string,
  normalize: (raw: Record<string, unknown>, index: number) => T,
  orgId?: string,
): Promise<T[]> {
  const response = await readCatalog(path, orgId);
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
export async function readPackageOptions(rows: unknown[], orgId?: string): Promise<SoftwareOption[]> {
  return Promise.all(
    rows.map(async (value, index) => {
      const row = value as Record<string, unknown>;
      const id = String(row.id ?? '');
      const [versions, methods] = await Promise.allSettled([
        id ? readListOf(`/software/catalog/${id}/versions`, 'versions', normalizeVersion, orgId) : [],
        id ? readListOf(`/software/catalog/${id}/install-methods`, 'installMethods', normalizeInstallMethod, orgId) : [],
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

export const defaultVersionIdOf = (item: SoftwareOption | undefined) =>
  (item?.versions.find((version) => version.isLatest) ?? item?.versions[0])?.id ?? "";
export const enabledMethodsOf = (item: SoftwareOption | undefined) =>
  item?.installMethods.filter((method) => method.enabled) ?? [];
/**
 * A catalog item is deployable when it has an uploaded version OR at least one
 * enabled package-manager method (winget/Homebrew items ship zero versions).
 */
export function isDeployableSoftware(item: SoftwareOption): boolean {
  return !item.readFailed && (item.versions.length > 0 || enabledMethodsOf(item).length > 0);
}
/**
 * Manager path = the item has no uploaded version to deploy, so the install is
 * delegated to winget/Homebrew. An item carrying BOTH keeps the version path
 * (the API accepts exactly one of softwareVersionId / catalogId).
 */
export function usesManagerPath(item: SoftwareOption | undefined): boolean {
  if (!item || item.readFailed) return false;
  return item.versions.length === 0 && enabledMethodsOf(item).length > 0;
}

/**
 * How a package is installed on one device: the version (the latest one if it
 * fits the device's system, else the newest that does) or the package manager.
 * Null when nothing of it fits.
 */
export function deployableOn(
  item: SoftwareOption,
  os: string,
): { version: SoftwareVersionOption } | { manager: InstallMethodOption } | null {
  if (!isDeployableSoftware(item)) return null;
  if (usesManagerPath(item)) {
    const manager = enabledMethodsOf(item).find((method) => method.platform === os);
    return manager ? { manager } : null;
  }
  const fits = (version: SoftwareVersionOption) => {
    if (version.supportedOs.length > 0) return version.supportedOs.includes(os);
    const installerOs = version.fileType ? osForInstaller(`installer.${version.fileType}`) : null;
    return installerOs === null || installerOs === os;
  };
  const version = item.versions.find((one) => one.isLatest && fits(one)) ?? item.versions.find(fits);
  return version ? { version } : null;
}
