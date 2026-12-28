import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { requireScope, requirePermission } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { listContractHourPeriods } from '../../services/contractHourPeriodsRead';
import { withOverageInvoiceNames } from '../../services/contractRecordNames';
import { contractActorFrom, handleContractError, recordNameReaderFrom } from './contracts';

export const contractHourPeriodRoutes = new Hono();
const scopes = requireScope('partner', 'system');
const readPerm = requirePermission(PERMISSIONS.CONTRACTS_READ.resource, PERMISSIONS.CONTRACTS_READ.action);
const idParam = z.object({ id: z.string().guid() });
const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(24),
  cursor: z.string().regex(/^\d{4}-\d{2}-\d{2}\|[0-9a-fA-F-]{36}$/).optional(),
}).strict();

contractHourPeriodRoutes.get('/:id/hour-periods', scopes, readPerm,
  zValidator('param', idParam), zValidator('query', querySchema), async (c) => {
  try {
    const { id } = c.req.valid('param');
    const page = await listContractHourPeriods(id, c.req.valid('query'), contractActorFrom(c));
    return c.json({ data: { ...page, items: await withOverageInvoiceNames(id, page.items, recordNameReaderFrom(c)) } });
  } catch (err) { return handleContractError(c, err); }
});
