import { Hono } from 'hono';
import { authMiddleware, requireScope } from '../../middleware/auth';
import { configsRoutes } from './configs';
import { profilesRoutes } from './profiles';
import { jobsRoutes } from './jobs';
import { jobsBulkRoutes } from './jobsBulk';
import { finishOutstandingRead, seedSeriesRoutes } from './seedSeries';
import { snapshotsRoutes } from './snapshots';
import { reconcileRoutes } from './reconcile';
import { restoreRoutes } from './restore';
import { dashboardRoutes } from './dashboard';
import { backupHealthRoutes } from './health';
import { backupVerificationRoutes } from './verification';
import { vssRoutes } from './vss';
import { encryptionRoutes } from './encryption';
import { bmrRoutes, bmrPublicRoutes } from './bmr';
import { bmrRecoveryRoutes, bmrRecoveryPublicRoutes } from './bmrRecoveries';
import { vmRestoreRoutes } from './vmrestore';
import { mssqlRoutes } from './mssql';
import { hypervRoutes } from './hyperv';
import { slaRoutes } from './sla';
import { vaultRoutes } from './vault';
import { backupProviderRoutes } from './providers';
import { storageCredentialRoutes } from './storageCredentials';

export const backupRoutes = new Hono();

// Public recovery endpoints (token-based auth, no JWT required).
// Must be mounted BEFORE the authMiddleware wildcard.
backupRoutes.route('/', bmrPublicRoutes);
// Bare-metal recovery W04a: code-exchange and phase-progress are also
// token-less/token-authed public endpoints — same placement requirement.
backupRoutes.route('/', bmrRecoveryPublicRoutes);

backupRoutes.use('/seed-series/:id/outstanding', finishOutstandingRead);
backupRoutes.use('*', authMiddleware);
backupRoutes.use('*', requireScope('organization', 'partner', 'system'));

backupRoutes.route('/', configsRoutes);
// /backup/storage-credentials/* — carries its own prefix, like configsRoutes.
backupRoutes.route('/', storageCredentialRoutes);
backupRoutes.route('/', profilesRoutes);
backupRoutes.route('/', jobsRoutes);
// POST /backup/jobs/bulk (#7947 W8a); no collision with /jobs/:id/cancel, /jobs/run/:deviceId or /jobs/run-all.
backupRoutes.route('/', jobsBulkRoutes);
backupRoutes.route('/', seedSeriesRoutes);
backupRoutes.route('/', snapshotsRoutes);
backupRoutes.route('/', reconcileRoutes);
backupRoutes.route('/', restoreRoutes);
backupRoutes.route('/', dashboardRoutes);
// GET /backup/health/devices. Mounted AFTER dashboardRoutes and BEFORE
// backupVerificationRoutes is irrelevant for correctness — '/health/devices'
// and '/health' are distinct static paths — but keeping the two health
// surfaces adjacent makes the split obvious to the next reader.
backupRoutes.route('/', backupHealthRoutes);
backupRoutes.route('/', backupVerificationRoutes);
backupRoutes.route('/', bmrRoutes);
backupRoutes.route('/', bmrRecoveryRoutes);
backupRoutes.route('/', vmRestoreRoutes);
backupRoutes.route('/', mssqlRoutes);
backupRoutes.route('/hyperv', hypervRoutes);
backupRoutes.route('/vss', vssRoutes);
backupRoutes.route('/encryption', encryptionRoutes);
backupRoutes.route('/sla', slaRoutes);
backupRoutes.route('/vault', vaultRoutes);
// #6008 W01 — /backup/providers/*. Mounted at '/' because the sub-router
// carries its own '/providers' prefix, like configsRoutes and dashboardRoutes.
backupRoutes.route('/', backupProviderRoutes);
