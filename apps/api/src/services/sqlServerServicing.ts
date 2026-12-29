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

/**
 * The row the agent adds for each instance, with the patch level of its setup key as the
 * version (agent/internal/collectors/software_sqlserver.go).
 */
const INSTANCE = /^Microsoft SQL Server (20\d\d) instance \S.*$/i;

/** The entry of a full installation. It keeps the first version, or has none. */
const FULL_INSTALLATION = /^Microsoft SQL Server (20\d\d)(?: \(64-bit\))?$/i;

/** An installed row that is one SQL Server instance. */
export const isSqlServerInstance = (name: string): boolean => INSTANCE.test(name.trim());

/** The build of an installed entry that shows its patch level, or null. */
export function installedSqlServer(name: string, version: string | null): SqlServerBuild | null {
  const release = (LOCALDB.exec(name.trim()) ?? INSTANCE.exec(name.trim()))?.[1];
  const build = release && version ? readSqlServerBuild(version) : null;
  return build && build.release === release ? build : null;
}

/** Whether the fix is for the track and release of the installed build. */
export function sqlServerFixApplies(installed: SqlServerBuild, fix: { productName: string; fixedBuild: string }): boolean {
  const build = readSqlServerBuild(fix.fixedBuild);
  return build !== null
    && build.release === installed.release
    && build.track === installed.track
    && sqlServerRelease(fix.productName) === installed.release;
}

/**
 * The names of installed SQL Servers whose patch level is not known, so that no CVE can be
 * found or ruled out: an instance with no build the table above can read, and a full
 * installation on a device whose agent does not list the instances yet.
 */
export function uncheckedSqlServers(installed: ReadonlyArray<{ name: string; version: string | null }>): string[] {
  const listed = new Set(installed.flatMap((row) => INSTANCE.exec(row.name.trim())?.[1] ?? []));
  const names = installed.filter((row) => {
    if (isSqlServerInstance(row.name)) return installedSqlServer(row.name, row.version) === null;
    const release = FULL_INSTALLATION.exec(row.name.trim())?.[1];
    return release !== undefined && !listed.has(release);
  }).map((row) => row.name.trim());
  return [...new Set(names)].sort();
}
