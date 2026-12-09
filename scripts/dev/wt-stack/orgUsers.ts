// #13687 — organization-scope sign-ins that `wt-stack up --org-users` seeds
// (seed-org-users.sql), so a QA run can look at what an org user sees.
// Dev-stack credentials only; the Org Viewer has no backup:read.
export const ORG_USERS = {
  admin: { email: 'orgadmin@breeze.local', password: 'BreezeOrg123!', name: 'E2E Org Admin', role: 'Org Admin' },
  viewer: { email: 'orgviewer@breeze.local', password: 'BreezeOrg123!', name: 'E2E Org Viewer', role: 'Org Viewer' },
} as const;
