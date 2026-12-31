import { Hono } from 'hono';
import { authMiddleware } from '../../middleware/auth';
import { listRoutes } from './list';
import { approvalsRoutes } from './approvals';
import { holdsRoutes } from './holds';
import { complianceRoutes } from './compliance';
import { operationsRoutes } from './operations';
import { installRoutes } from './install';
import { appOptionsRoutes } from './appOptions';

export const patchRoutes = new Hono();

patchRoutes.use('*', authMiddleware);

patchRoutes.route('/', appOptionsRoutes);
patchRoutes.route('/', operationsRoutes);
patchRoutes.route('/', installRoutes);
patchRoutes.route('/', complianceRoutes);
patchRoutes.route('/', approvalsRoutes);
patchRoutes.route('/', holdsRoutes);
patchRoutes.route('/', listRoutes);
