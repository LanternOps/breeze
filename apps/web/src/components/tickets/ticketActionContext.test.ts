import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// What the open ticket draws and writes from. A message of one of these can
// arrive after the person has moved on, so it has to be able to name its ticket.
const CARDS = [
  'MergeTicketDialog', 'TicketMoveOrgDialog', 'TicketPartsCard', 'TicketLinksCard', 'TicketWorkPanel', 'TicketQuickTimeEntry',
  'TicketApprovalsPanel', 'TicketInvoiceAction', 'TicketRequesterBlock', 'TicketBudgetCard', 'RecordApprovalDialog',
];

it.each(CARDS)('%s acts through the open ticket', (name) => {
  const source = readFileSync(join(import.meta.dirname, `${name}.tsx`), 'utf8');
  expect(source).toContain('const runAction = useTicketAction();');
  expect(source).not.toMatch(/import \{[^}]*\brunAction\b[^}]*\} from/);
});
