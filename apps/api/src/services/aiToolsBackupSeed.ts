import { and } from 'drizzle-orm';
import { hasDbAccessContext } from '../db';
import { devices } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { resolveScopedOrgId } from '../routes/backup/helpers';
import { inToolDbPhase } from './aiToolDbContext';
import { MAX_TOOL_RESULT_CHARS } from './aiToolOutput';
import { deviceScopeCondition, siteAllowlistOf } from './aiToolsSiteScope';
import { clip } from './aiToolsSoftwareShared';
import { checkpointReadError, findSeedSeries, listOpenSeedSeries, prepareOutstanding } from './backupSeedReads';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

const MAX_PATH_CHARS = 512;

// Keep whole entries (including their reasons) and the truncation signal even
// when escaped path text would otherwise overflow the model's result budget.
function page(rows: unknown[], limit: number, truncated = false) {
  const data = [];
  let remaining = MAX_TOOL_RESULT_CHARS - 64;
  for (const row of rows) {
    remaining -= JSON.stringify(row).length + 1;
    if (remaining < 0 || data.length === limit) break;
    data.push(row);
  }
  return { data, truncated: truncated || data.length < rows.length };
}

export async function querySeedSeries(input: Record<string, unknown>, auth: AuthContext, limit: number) {
  const orgId = resolveScopedOrgId(auth, input.orgId as string | undefined);
  if (!orgId) return JSON.stringify({ error: 'orgId is required for this scope' });
  const scope = {
    orgId, allowedSiteIds: siteAllowlistOf(auth),
    deviceCondition: and(deviceScopeCondition(auth, devices.id), notParkedDeviceCondition()),
  };
  if (input.action === 'list_seed_series') {
    const rows = await listOpenSeedSeries(scope, input.deviceId as string | undefined, limit + 1);
    if (!rows) return JSON.stringify({ error: 'Device not found or access denied' });
    if (!rows.length) return JSON.stringify({
      data: [], truncated: false,
      message: 'No first backup in progress. Use list_jobs or get_backup_status to check whether the device has backups.',
    });
    return JSON.stringify(page(rows.map(({ filesCoveredOnly, ...row }) => ({
      ...row, filesCovered: filesCoveredOnly ?? row.filesCovered, holdReason: clip(row.holdReason),
    })), limit));
  }

  const seriesId = input.seriesId;
  if (typeof seriesId !== 'string') return JSON.stringify({ error: 'seriesId is required' });
  if (hasDbAccessContext()) return JSON.stringify({ error: 'Cannot read a checkpoint inside a transaction' });
  const read = await inToolDbPhase(auth, async () => {
    const series = await findSeedSeries(scope, seriesId);
    if (!series || (input.deviceId && input.deviceId !== series.deviceId)) return { error: 'Series not found' };
    if (series.epoch === 0) return { data: [], truncated: false, message: 'No checkpoint yet.' };
    return prepareOutstanding(series, auth.user.id);
  });
  if (typeof read !== 'function') return JSON.stringify(read);
  try {
    const { data, truncated } = await read();
    const result = page(data.map(({ path, reason }) => ({ path: clip(path, MAX_PATH_CHARS), reason })), limit, truncated);
    const pathsClipped = data.slice(0, result.data.length).some(file => file.path.length > MAX_PATH_CHARS);
    return JSON.stringify({ ...result, pathsClipped: pathsClipped || undefined });
  } catch (err) {
    const { error, retryAfter } = checkpointReadError(err);
    return JSON.stringify({ error, retryAfter });
  }
}
