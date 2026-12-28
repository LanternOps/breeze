import { Hono } from 'hono';
import { authMiddleware } from '../../middleware/auth';
import { crudRoutes } from './crud';
import { featureLinkRoutes } from './featureLinks';
import { assignmentRoutes } from './assignments';
import { resolutionRoutes } from './resolution';
import { patchJobRoutes } from './patchJobs';
import { wakeStatusRoutes } from './wakeStatus';
import { reachRoutes } from './reach';
import { precedenceRoutes } from './precedence';
import { automationRunRoutes } from './automationRuns';

export const configPolicyRoutes = new Hono();

configPolicyRoutes.use('*', authMiddleware);

// Mount static-path routes first to avoid /:id catching them
configPolicyRoutes.route('/', resolutionRoutes);   // /effective/:deviceId
configPolicyRoutes.route('/', assignmentRoutes);     // /assignments/target + /:id/assignments
configPolicyRoutes.route('/', patchJobRoutes);       // /:id/patch-job, /:id/patch-settings, /:id/resolve-patch-config/:deviceId
configPolicyRoutes.route('/', featureLinkRoutes);    // /:id/features
configPolicyRoutes.route('/', wakeStatusRoutes);    // /:id/wake-status (WOL tab panel)
configPolicyRoutes.route('/', reachRoutes);          // /reach (batch) + /:id/reach; before crud so /reach is not /:id
configPolicyRoutes.route('/', precedenceRoutes);     // /:id/precedence (outranked counts per feature)
configPolicyRoutes.route('/', automationRunRoutes);  // /:id/automation-runs (run history of the policy's automations)
configPolicyRoutes.route('/', crudRoutes);           // / and /:id
