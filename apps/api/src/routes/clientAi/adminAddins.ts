import { Hono } from 'hono';
import { clientAiAddinManifests } from '../../config/clientAiAddins';
import { requirePermission } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';

/**
 * AI for Office: the manifest address of each add-in, for the last step of the
 * setup in the console. Mounted onto clientAiAdminRoutes (admin.ts), so the
 * group's sign-in, feature and partner gates apply. The permission is the one
 * the other reads of the setup ask for. The addresses come from the server's
 * own setting alone and belong to no organization.
 */
export const clientAiAdminAddinRoutes = new Hono();

clientAiAdminAddinRoutes.get(
  '/addin-manifests',
  requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action),
  (c) => c.json({ data: clientAiAddinManifests() }),
);
