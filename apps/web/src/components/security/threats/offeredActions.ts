import type { FindingAction, FindingRow } from '@breeze/shared';
import { ENABLE_EDR_INTEGRATIONS } from '@/lib/featureFlags';

/**
 * The actions of a row as the server gives them. While the EDR integrations are
 * switched off in this build, the rows of every source but Breeze are only for
 * reading: they have none, "Create incident" included.
 */
export function offeredActions(row: FindingRow, edrOn: boolean = ENABLE_EDR_INTEGRATIONS): FindingAction[] {
  return row.kind === 'breeze' || edrOn ? row.actions : [];
}
