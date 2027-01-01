import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { ApproveSeveralDialog, useApproveSeveral } from './ApproveSeveralDialog';
import type { OrgCount } from './networkAssetBulkActions';

const COUNTS: OrgCount[] = [
  { orgId: 'org-1', orgName: 'Contoso', count: 12 },
  { orgId: 'org-2', orgName: 'Fabrikam', count: 3 },
];

describe('ApproveSeveralDialog', () => {
  const open = (counts: OrgCount[] | null = COUNTS) => {
    const onAnswer = vi.fn();
    render(<ApproveSeveralDialog counts={counts} onAnswer={onAnswer} />);
    return onAnswer;
  };

  it('names each organization with its number, and says that it is all or none', () => {
    open();
    const dialog = screen.getByRole('dialog', { name: 'Approve the assets of several organizations?' });
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Contoso: 12', 'Fabrikam: 3']);
    expect(dialog).toHaveTextContent('All of them are approved, or none.');
  });

  it('two organizations of one name are two lines', () => {
    open([COUNTS[0]!, { ...COUNTS[1]!, orgName: 'Contoso' }]);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Contoso: 12', 'Contoso: 3']);
  });

  it('is not there without a question', () => {
    open(null);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each<[string, () => void, boolean]>([
    ['Approve', () => fireEvent.click(screen.getByTestId('network-assets-approve-several-confirm')), true],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })), false],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }), false],
  ])('%s answers once', (_name, press, answer) => {
    const onAnswer = open();
    press();
    expect(onAnswer.mock.calls).toEqual([[answer]]);
  });
});

describe('useApproveSeveral', () => {
  const setup = () => renderHook(() => useApproveSeveral());

  it('asks with the counts and hands on the answer', async () => {
    const { result } = setup();
    let answer!: Promise<boolean>;
    act(() => { answer = result.current.confirm(COUNTS); });
    expect(result.current.counts).toEqual(COUNTS);
    act(() => result.current.onAnswer(true));
    await expect(answer).resolves.toBe(true);
    expect(result.current.counts).toBeNull();
  });

  it('a second question, or a page that is gone, answers the first with no', async () => {
    const { result, unmount } = setup();
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => { first = result.current.confirm(COUNTS); });
    act(() => { second = result.current.confirm([COUNTS[1]!]); });
    await expect(first).resolves.toBe(false);
    expect(result.current.counts).toEqual([COUNTS[1]]);
    unmount();
    await expect(second).resolves.toBe(false);
  });
});
