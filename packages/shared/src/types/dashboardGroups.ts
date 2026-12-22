/**
 * Device groups on the dashboard (#13139): the answer of
 * `GET /users/me/preferences/dashboard-groups`.
 */

/** When a group's members were last brought in line with its rule, as the group routes answer it. */
export interface DashboardGroupEvaluation {
  state: 'pending' | 'partial' | 'current';
  evaluatedAt: string | null;
  failedOrgs: number;
  failedAt: string | null;
}

/** A device group shown on the user's dashboard. */
export interface DashboardGroup {
  id: string;
  name: string;
  ownerScope: 'organization' | 'partner';
  orgId: string | null;
  siteId: string | null;
  type: 'static' | 'dynamic';
  /** Null for a partner group read in an organization session (the group routes redact it the same way). */
  evaluation: DashboardGroupEvaluation | null;
}
