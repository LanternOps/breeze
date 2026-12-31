// Placeholder: a later part (W11 of #15677) fills this file.
import type { FindingActionName, FindingKey, FindingRow } from '@breeze/shared';

/** What became of one action on several findings. Each finding is in one of the three lists. */
export interface SendResult {
  sent: FindingKey[];
  refused: Array<{ key: FindingKey; reason: string }>;
  notSent: Array<{ key: FindingKey; reason: string }>;
}

/** Sends one action for these findings. This version sends nothing and says so of every row. */
export async function sendFindingAction(_action: FindingActionName, rows: FindingRow[]): Promise<SendResult> {
  return { sent: [], refused: [], notSent: rows.map(({ key }) => ({ key, reason: '' })) };
}
