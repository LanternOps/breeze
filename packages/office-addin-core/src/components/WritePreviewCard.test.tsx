import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { WritePreviewCard } from './WritePreviewCard';
import type { PendingApproval } from '../approval/approvalStore';
import type { CellValue, WritePreview } from '../api/types';

afterEach(cleanup);

function approval(preview: WritePreview): PendingApproval {
  return {
    toolUseId: 'tu-1',
    toolName: preview.toolName,
    input: {},
    preview,
    requestedAt: Date.UTC(2026, 5, 14, 12, 0),
  };
}

describe('WritePreviewCard', () => {
  it('renders the header with the plain name of the tool and the target', () => {
    const { getByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'summary',
          toolName: 'create_sheet',
          target: 'Budget',
          description: 'Create a sheet named Budget',
        })}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    const card = getByTestId('write-preview-card');
    expect(card.textContent).toContain('Create sheet');
    expect(card.textContent).not.toContain('create_sheet');
    expect(card.textContent).toContain('Budget');
  });

  it('renders a summary variant as a one-line description', () => {
    const { getByTestId, queryByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'summary',
          toolName: 'create_sheet',
          target: 'Budget',
          description: 'Create a sheet named Budget',
        })}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    expect(getByTestId('write-preview-card').textContent).toContain('Create a sheet named Budget');
    expect(queryByTestId('write-preview-text')).toBeNull();
  });

  it('renders a grid variant with the after matrix and changed-cell count', () => {
    const { getByTestId, queryByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'grid',
          toolName: 'write_range',
          target: 'Sheet1!A1:A2',
          before: [['old'], ['keep']],
          after: [['new'], ['keep']],
          changedCount: 1,
        })}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    const card = getByTestId('write-preview-card');
    expect(card.textContent).toContain('new');
    // before of a changed cell is shown struck-through
    expect(card.textContent).toContain('old');
    expect(card.textContent).toContain('1 cell(s) will change');
    expect(queryByTestId('write-preview-text')).toBeNull();
  });

  it('renders a text variant showing the full after body (new draft, no before)', () => {
    const body = 'Hi Sam,\n\nThanks for reaching out. I will follow up tomorrow.\n\nBest,\nAlex';
    const { getByTestId, queryByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'text',
          toolName: 'draft_reply',
          target: 'Reply',
          after: body,
        })}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    expect(getByTestId('write-preview-text')).toBeTruthy();
    expect(getByTestId('write-preview-text-after').textContent).toContain('Thanks for reaching out');
    // No existing draft → no before block.
    expect(queryByTestId('write-preview-text-before')).toBeNull();
  });

  it('renders before AND after blocks for a text variant revising an existing draft', () => {
    const { getByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'text',
          toolName: 'draft_reply',
          target: 'Reply all',
          before: 'Old draft text.',
          after: 'Revised draft text.',
        })}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    expect(getByTestId('write-preview-text-before').textContent).toContain('Old draft text.');
    expect(getByTestId('write-preview-text-after').textContent).toContain('Revised draft text.');
  });

  function renderCard(preview: WritePreview) {
    return render(<WritePreviewCard approval={approval(preview)} onApply={() => {}} onReject={() => {}} />);
  }
  const grid = (before: CellValue[][], after: CellValue[][]): WritePreview => ({
    kind: 'grid',
    toolName: 'write_range',
    target: 'Sheet1!A1:C1',
    before,
    after,
    changedCount: 1,
  });

  it('says how many formulas a write overwrites', () => {
    const { getByTestId } = renderCard(grid([['=SUM(A2:A9)', '=B2', '=C2']], [[1, 2, '=C2']]));
    expect(getByTestId('write-preview-formulas').textContent).toBe('2 formulas will be overwritten');
  });

  it('does not speak of formulas when none is overwritten', () => {
    const { queryByTestId } = renderCard(grid([['old', "'=text", '=C2']], [['=NEW()', 2, '=C2']]));
    expect(queryByTestId('write-preview-formulas')).toBeNull();
  });

  it('says so when nothing is left, instead of an empty box', () => {
    const { getByTestId } = renderCard({ kind: 'text', toolName: 'find_replace', target: '3 places', before: 'old', after: '' });
    expect(getByTestId('write-preview-text-after').textContent).toContain('(nothing)');
  });

  it('the boxes that scroll can be reached with the keyboard and have a name', () => {
    const { getByRole } = renderCard({ kind: 'text', toolName: 'draft_reply', target: 'x', before: 'old', after: 'new' });
    for (const name of ['Before', 'After']) expect(getByRole('region', { name }).tabIndex).toBe(0);
    cleanup();
    expect(renderCard(grid([['a']], [['b']])).getByRole('region', { name: 'Cells' }).tabIndex).toBe(0);
  });

  it('renders text content as plain text (no HTML injection)', () => {
    const { getByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'text',
          toolName: 'draft_reply',
          target: 'Reply',
          after: '<img src=x onerror="alert(1)">hello',
        })}
        onApply={() => {}}
        onReject={() => {}}
      />,
    );
    const after = getByTestId('write-preview-text-after');
    // The angle-bracket payload is rendered as escaped text, not a live <img> node.
    expect(after.querySelector('img')).toBeNull();
    expect(after.textContent).toContain('<img src=x onerror="alert(1)">hello');
  });

  it('fires onApply / onReject from the buttons', () => {
    const onApply = vi.fn();
    const onReject = vi.fn();
    const { getByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'text',
          toolName: 'draft_reply',
          target: 'Reply',
          after: 'Body',
        })}
        onApply={onApply}
        onReject={onReject}
      />,
    );
    fireEvent.click(getByTestId('approval-apply'));
    fireEvent.click(getByTestId('approval-reject'));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('disables Apply/Reject when busy', () => {
    const { getByTestId } = render(
      <WritePreviewCard
        approval={approval({
          kind: 'text',
          toolName: 'draft_reply',
          target: 'Reply',
          after: 'Body',
        })}
        onApply={() => {}}
        onReject={() => {}}
        busy
      />,
    );
    expect((getByTestId('approval-apply') as HTMLButtonElement).disabled).toBe(true);
    expect((getByTestId('approval-reject') as HTMLButtonElement).disabled).toBe(true);
  });
});
