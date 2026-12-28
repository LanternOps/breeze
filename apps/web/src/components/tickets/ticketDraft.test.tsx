import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TicketCategoryField, categoryChoices, ticketDraftBody } from './ticketDraft';

describe('ticketDraftBody', () => {
  it('trims the text and leaves out what was not filled in', () => {
    expect(ticketDraftBody({ subject: ' Printer ', description: '\n', priority: undefined, categoryId: '' })).toEqual({ subject: 'Printer' });
    expect(ticketDraftBody({ subject: 'Printer', description: ' jams ', priority: 'high', categoryId: 'c' }))
      .toEqual({ subject: 'Printer', description: 'jams', priority: 'high', categoryId: 'c' });
  });
});

describe('categoryChoices', () => {
  it('puts a child after its parent and names both; one whose parent is not offered stands alone', () => {
    expect(categoryChoices([
      { id: 'child', name: 'Printers', parentId: 'root' },
      { id: 'orphan', name: 'Lost', parentId: 'missing' },
      { id: 'root', name: 'Hardware', parentId: null },
    ])).toEqual([
      { id: 'orphan', label: 'Lost' },
      { id: 'root', label: 'Hardware' },
      { id: 'child', label: 'Hardware / Printers' },
    ]);
  });

  it('loses no category, also under a child or in a circle', () => {
    const ids = categoryChoices([
      { id: 'a', name: 'A', parentId: null }, { id: 'b', name: 'B', parentId: 'a' }, { id: 'c', name: 'C', parentId: 'b' },
      { id: 'x', name: 'X', parentId: 'y' }, { id: 'y', name: 'Y', parentId: 'x' },
    ]).map((c) => c.id);
    expect([...ids].sort()).toEqual(['a', 'b', 'c', 'x', 'y']);
  });
});

it('a failed read of the categories is said at the field and leaves it usable', () => {
  render(<TicketCategoryField id="c" testId="cat" value="" onChange={vi.fn()} read={{ categories: [], error: { kind: 'server', title: 'x', message: '', retryable: true } as never, reload: vi.fn() }} />);
  expect(screen.getByTestId('cat')).toBeEnabled();
  expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
});
