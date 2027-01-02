import { describe, expect, it } from 'vitest';
import { FINDING_KINDS, findingStateOf, parseFindingKey } from '@breeze/shared';
import { offeredActions } from './offeredActions';
import { EXAMPLE_ROWS, exampleAnswer, exampleRow } from './threatsTestKit';

describe('offeredActions', () => {
  it('with the EDR switch off only Breeze rows keep actions', () => {
    for (const kind of FINDING_KINDS) {
      const row = exampleRow(kind);
      expect(row.actions.length, kind).toBeGreaterThan(0);
      expect(offeredActions(row, true), kind).toEqual(row.actions);
      expect(offeredActions(row, false), kind).toEqual(kind === 'breeze' ? row.actions : []);
    }
  });

  it('keeps the reason of a blocked action', () => {
    const row = exampleRow('breeze', { state: 'contained' });
    expect(offeredActions(row, false)).toContainEqual({ name: 'quarantine', blocked: 'already_contained' });
  });

  it('follows the switch of this build, which is off in tests', () => {
    expect(offeredActions(exampleRow('s1'))).toEqual([]);
  });
});

describe('the example rows', () => {
  it('hold together as the contract says', () => {
    for (const row of EXAMPLE_ROWS) {
      expect(parseFindingKey(row.key), row.key).toEqual({ kind: row.kind, id: row.id });
      expect(findingStateOf(row.kind, row.status), row.key).toBe(row.state);
      expect(row.closedAt !== null, row.key).toBe(row.state === 'closed');
    }
    expect(new Set(EXAMPLE_ROWS.map((row) => row.key)).size).toBe(EXAMPLE_ROWS.length);
    expect(new Set(EXAMPLE_ROWS.map((row) => row.kind))).toEqual(new Set(FINDING_KINDS));
  });

  it('a state that the kind does not have is no row', () => {
    expect(() => exampleRow('huntress', { state: 'contained' })).toThrow();
  });

  it('an answer counts the rows it holds', () => {
    const rows = [exampleRow('breeze'), exampleRow('s1', { state: 'contained', severity: 'high' })];
    const answer = exampleAnswer(rows);
    expect(answer.pagination.total).toBe(2);
    expect(answer.counts.state).toEqual({ open: 1, in_progress: 0, contained: 1, closed: 0 });
    expect(answer.counts.withoutIncident).toBe(2);
  });
});
