import { compareBuilds } from './versionCompare';

/**
 * SQL Server has two servicing tracks per version (#15625): GDR gets security fixes
 * only, CU gets everything. MSRC lists a fixed build for each, and the builds of the
 * GDR track are always the lower ones, so a build may only be compared with a fix of
 * its own track.
 */
export type SqlServerTrack = 'gdr' | 'cu';

export interface SqlServerBuild {
  /** `2019` */
  release: string;
  track: SqlServerTrack;
}

/**
 * By major version, the first revision of each track. The build itself tells the track:
 * checked against every SQL Server build in the MSRC documents of 2023 to 2026. For
 * 2016 only Service Pack 3 is listed, the older ones get no fixes any more; its second
 * track is the Azure Connect Feature Pack. The tracks of 2014 and older overlap, so
 * their builds are not readable here.
 */
const TRACKS: Record<string, { release: string; gdr: number; cu: number }> = {
  13: { release: '2016', gdr: 6300, cu: 7000 },
  14: { release: '2017', gdr: 1000, cu: 3000 },
  15: { release: '2019', gdr: 2000, cu: 4000 },
  16: { release: '2022', gdr: 1000, cu: 4000 },
  17: { release: '2025', gdr: 1000, cu: 4000 },
};

/** `15.0.2220.5` -> SQL Server 2019, GDR. Null for a build that is not in the table. */
export function readSqlServerBuild(version: string): SqlServerBuild | null {
  const match = /^(\d+)\.0\.(\d+)(?:\.\d+)*$/.exec(version.trim());
  const line = match ? TRACKS[match[1]!] : undefined;
  if (!match || !line) return null;
  const revision = Number(match[2]);
  if (revision < line.gdr) return null;
  return { release: line.release, track: revision < line.cu ? 'gdr' : 'cu' };
}

/** The release of an MSRC product that is the database engine: not a driver, Management Studio or an extension. */
export function sqlServerRelease(productName: string): string | null {
  return /^Microsoft SQL Server (20\d\d)\b/i.exec(productName.trim())?.[1] ?? null;
}

/**
 * Installed entries whose version is the patch level. Most entries of SQL Server keep
 * the version of the original installation: "T-SQL Language Service" says 15.0.2000.5
 * on a device that has GDR 15.0.2220.5.
 */
const LOCALDB = /^Microsoft SQL Server (20\d\d) LocalDB$/i;

/** An installed row, as far as SQL Server needs it. */
export interface InstalledRow {
  name: string;
  version: string | null;
  kind?: string | null;
}

/**
 * The row the agent adds for each instance, with the patch level of its setup key as the
 * version (agent/internal/collectors/software_sqlserver.go). The agent marks it, since any
 * program can have such a name.
 */
export const SQL_SERVER_INSTANCE_KIND = 'sql_server_instance';
export const isSqlServerInstance = (row: { kind?: string | null }): boolean => row.kind === SQL_SERVER_INSTANCE_KIND;

/** The entry of a full installation. It keeps the first version, or has none. */
const FULL_INSTALLATION = /^Microsoft SQL Server (20\d\d)(?: R2)?(?: \(64-bit\))?$/i;

/** The build of an installed entry that shows its patch level, or null. */
export function installedSqlServer(row: InstalledRow): SqlServerBuild | null {
  const release = isSqlServerInstance(row) ? sqlServerRelease(row.name) : LOCALDB.exec(row.name.trim())?.[1];
  const build = release && row.version ? readSqlServerBuild(row.version) : null;
  return build && build.release === release ? build : null;
}

export interface SqlServerFix {
  productName: string;
  fixedBuild: string;
}

/** Whether the fix is for the track and release of the installed build. */
export function sqlServerFixApplies(installed: SqlServerBuild, fix: SqlServerFix): boolean {
  const build = readSqlServerBuild(fix.fixedBuild);
  return build !== null
    && build.release === installed.release
    && build.track === installed.track
    && sqlServerRelease(fix.productName) === installed.release;
}

/** `Microsoft SQL Server 2022 for x64-based Systems (CU 26)` -> `2022 CU26`. Null when the name has no CU. */
function cumulativeUpdate(productName: string): string | null {
  const number = /\bCU ?(\d+)\b/i.exec(productName)?.[1];
  return number ? `${sqlServerRelease(productName)} CU${number}` : null;
}

function raise(highest: Map<string, string>, key: string, build: string): void {
  const known = highest.get(key);
  if (!known || compareBuilds(build, known) > 0) highest.set(key, build);
}

/** The highest build MSRC names for each CU, over the fixes of every CVE. */
export function highestBuildPerCu(fixes: ReadonlyArray<SqlServerFix>): Map<string, string> {
  const highest = new Map<string, string>();
  for (const fix of fixes) {
    const cu = cumulativeUpdate(fix.productName);
    if (cu) raise(highest, cu, fix.fixedBuild.trim());
  }
  return highest;
}

/**
 * Whether the installed build has the fix of one CVE, given all its fixes for that release
 * and track. MSRC can list one for each of two CUs: 16.0.4275.2 (CU 26) and 16.0.4305.5
 * (CU 27) for CVE-2026-67645. The highest build has the fix, and so has everything above it.
 * Below it, a build has the fix only when it belongs to a CU with a fix of its own: from that
 * fix up to the highest build MSRC names for this CU. A build in between that MSRC does not
 * name counts as the next CU, which starts there without the fix.
 *
 * For two builds of the same CU, the higher one counts.
 */
export function hasSqlServerFix(installed: string, fixes: ReadonlyArray<SqlServerFix>, highestPerCu: ReadonlyMap<string, string>): boolean {
  const perCu = new Map<string, string>();
  for (const fix of fixes) raise(perCu, cumulativeUpdate(fix.productName) ?? '', fix.fixedBuild.trim());
  const needed = [...perCu.values()];
  if (needed.length > 0 && needed.every((build) => compareBuilds(installed, build) >= 0)) return true;
  return [...perCu].some(([cu, build]) => {
    const last = highestPerCu.get(cu);
    return last !== undefined && compareBuilds(installed, build) >= 0 && compareBuilds(installed, last) <= 0;
  });
}

/**
 * The installed SQL Servers whose patch level is not known, so that no CVE can be found or
 * ruled out: an instance or LocalDB with no build the table above can read, and a full
 * installation on a device whose agent does not list the instances. `release` is null when
 * the agent could not tell it.
 */
export function uncheckedSqlServers(installed: ReadonlyArray<InstalledRow>): Array<{ name: string; release: string | null }> {
  const listed = new Set(installed.filter(isSqlServerInstance).map((row) => sqlServerRelease(row.name)));
  const unchecked = new Map<string, string | null>();
  for (const row of installed) {
    const name = row.name.trim();
    if (isSqlServerInstance(row) || LOCALDB.test(name)) {
      if (!installedSqlServer(row)) unchecked.set(name, sqlServerRelease(name));
      continue;
    }
    const release = FULL_INSTALLATION.exec(name)?.[1];
    if (release && !listed.has(release)) unchecked.set(name, release);
  }
  return [...unchecked].map(([name, release]) => ({ name, release })).sort((a, b) => (a.name < b.name ? -1 : 1));
}
