/** Names an organization by its id; undefined when it is not known. */
export type OrgNamer = (orgId: string) => string | undefined;

/** Rows of several organizations, told apart: the organization stands beside each name. A row for all of them keeps its name. */
export function nameWithOrg<T extends { name: string; orgId?: string | null }>(rows: T[], orgName: OrgNamer | undefined): T[] {
  if (!orgName) return rows;
  return rows.map((row) => {
    const org = row.orgId ? orgName(row.orgId) : undefined;
    return org ? { ...row, name: `${row.name} · ${org}` } : row;
  });
}
