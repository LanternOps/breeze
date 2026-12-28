import { Hono } from 'hono';
import { authMiddleware } from '../../middleware/auth';
import { statusRoutes } from './status';
import { threatsRoutes } from './threats';
import { scansRoutes } from './scans';
import { fleetScansRoutes } from './fleetScans';
import { policiesRoutes } from './policies';
import { dashboardRoutes } from './dashboard';
import { postureRoutes } from './posture';
import { complianceRoutes } from './compliance';
import { recommendationsRoutes } from './recommendations';
import { recoveryKeysRoutes } from './recoveryKeys';
import { yaraRoutes } from './yara';
import { yaraIocImportRoutes } from './yaraIocImport';
import { yaraTestRoutes } from './yaraTest';
import { sweepsRoutes } from './sweeps';

export const securityRoutes = new Hono();

securityRoutes.use('*', authMiddleware);

securityRoutes.route('/', statusRoutes);
securityRoutes.route('/', threatsRoutes);
securityRoutes.route('/', scansRoutes);
securityRoutes.route('/', fleetScansRoutes);
securityRoutes.route('/', policiesRoutes);
securityRoutes.route('/', dashboardRoutes);
securityRoutes.route('/', postureRoutes);
securityRoutes.route('/', complianceRoutes);
securityRoutes.route('/', recoveryKeysRoutes);
securityRoutes.route('/', recommendationsRoutes);
securityRoutes.route('/', yaraRoutes);
securityRoutes.route('/', yaraIocImportRoutes);
securityRoutes.route('/', yaraTestRoutes);
securityRoutes.route('/', sweepsRoutes);

