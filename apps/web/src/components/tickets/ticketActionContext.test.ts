import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// What the open ticket draws and writes from. A message of one of these can
// arrive after the person has moved on, so it has to be able to name its ticket.
const CARDS = [
  'MergeTicketDialog', 'TicketMoveOrgDialog', 'TicketPartsCard', 'TicketLinksCard', 'TicketWorkPanel', 'TicketQuickTimeEntry',
  'TicketApprovalsPanel', 'TicketInvoiceAction', 'TicketRequesterBlock', 'TicketBudgetCard', 'RecordApprovalDialog',
];

const read = (name: string) => readFileSync(join(import.meta.dirname, `${name}.tsx`), 'utf8');

it.each(['TicketPartsCard', 'TicketQuickTimeEntry', 'TicketMoveOrgDialog', 'TicketChecklistCard'])('%s: "result not known" goes through the open ticket', (name) => {
  expect(read(name)).toMatch(/watchOutcome\(/);
  expect(read(name)).not.toMatch(/watchOutcome\(\)/);
});

it('TicketChecklistCard: every write goes through the open ticket', () => {
  const source = read('TicketChecklistCard');
  expect(source.match(/toastText: messageText\(\)|toastText,/g)).toHaveLength(source.match(/await runClientAction\(/g)!.length);
});

it.each(CARDS)('%s acts through the open ticket', (name) => {
  const source = read(name);
  expect(source).toContain('const runAction = useTicketAction();');
  expect(source).not.toMatch(/import \{[^}]*\brunAction\b[^}]*\} from/);
});
