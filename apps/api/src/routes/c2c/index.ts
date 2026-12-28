import { Hono } from 'hono';
import { authMiddleware } from '../../middleware/auth';
import { requireFeature } from '../../middleware/requireFeature';
import { connectionsRoutes } from './connections';
import { c2cConfigsRoutes } from './configs';
import { c2cJobsRoutes } from './jobs';
import { c2cItemsRoutes } from './items';
import { m365AuthRoutes } from './m365Auth';

export { m365CallbackRoute } from './m365Auth';

export const c2cRoutes = new Hono();

// Cloud Backup is a hidden feature (feature maturity registry): every /c2c route answers like a
// path no router owns unless BREEZE_PREVIEW_FEATURES lists c2c_backup. Before authentication, so a
// caller without credentials gets that same 404; once previewed, the normal 401. This router owns
// the /c2c prefix alone (index.ts), so use('*') reaches nothing else.
c2cRoutes.use('*', requireFeature('c2c_backup'));
c2cRoutes.use('*', authMiddleware);

c2cRoutes.route('/', connectionsRoutes);
c2cRoutes.route('/', c2cConfigsRoutes);
c2cRoutes.route('/', c2cJobsRoutes);
c2cRoutes.route('/', c2cItemsRoutes);
c2cRoutes.route('/', m365AuthRoutes);
