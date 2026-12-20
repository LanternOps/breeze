/**
 * `GET /orgs/sites/:id/summary` (#14514 W08): the counts on a site record's
 * Overview. Each count equals the row total of the list its link opens, with
 * that link's filters:
 *
 * - `devices`: the Devices tab (`POST /devices/query` with the site's
 *   organization and a `siteId equals` filter, default settings), per class.
 * - `alerts`: `GET /alerts?siteId=<id>&status=active,acknowledged`; `critical`
 *   and `high` add `&severity=`.
 * - `discoveredAssets`: `GET /discovery/assets?orgId=<org>&siteId=<id>`.
 * - `policies`: `GET /configuration-policies/assignments/target?level=site&targetId=<id>`.
 *
 * **Absent means no permission.** A section is present only when the caller
 * holds the permission its list enforces (`devices:read` for devices,
 * discoveredAssets and policies; `alerts:read` for alerts). An absent key is
 * never "zero".
 *
 * **A failed section fails the whole read.** The endpoint never answers 200
 * with a section missing because it could not be computed: any failure is a
 * non-2xx answer (503 `LIST_QUERY_TIMEOUT` when the device count runs over the
 * device list's time budget, 500 otherwise). So a 200 body's missing key always
 * means "no permission", and a non-2xx answer means "could not load" for every
 * count.
 */
export interface SiteSummary {
  siteId: string;
  orgId: string;
  /** `devices:read`. Agents (not Quick Support, parked or decommissioned), approved unlinked network assets, non-retired unlinked manual assets. */
  devices?: { agent: number; network: number; manual: number };
  /** `alerts:read`. Alerts owned by the site with status active or acknowledged; `critical` and `high` are subsets of `open`. */
  alerts?: { open: number; critical: number; high: number };
  /** `devices:read`. Discovered assets at the site, every approval status. */
  discoveredAssets?: { total: number };
  /**
   * `devices:read`. Configuration policy assignments at this site the caller may see. Also absent when
   * the Policies tab itself refuses the caller (a credential restricted to exact devices).
   */
  policies?: { assignedHere: number };
}
