import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import { ActionError } from '@/lib/runAction';

const api = vi.hoisted(() => ({ promoteScriptProposal: vi.fn(), overrideSaveScriptProposal: vi.fn() }));
vi.mock('@/lib/api/scriptProposals', () => api);

import SaveProposalToLibraryDialog from './SaveProposalToLibraryDialog';

const onClose = vi.fn();
const win = { named: 'Save to library', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

it('asks before a name, a description or an owner is lost, not for the goal it proposed', async () => {
  const show = (goal: string) => <SaveProposalToLibraryDialog proposalId="p1" goal={goal} onClose={onClose} />;
  const { rerender } = render(show('Restart the spooler'));
  expect(screen.getByRole('heading', { name: 'Save to library' })).toBeInTheDocument();
  expectClosesFreely(win);
  // The proposal is read again behind it: nobody typed anything.
  rerender(show('Restart the print spooler'));
  expectClosesFreely(win);
  type('promote-description-input', 'For the front desk');
  await expectAsks(win);
  type('promote-description-input', '');
  expectClosesFreely(win);
  type('promote-name-input', 'Spooler');
  await expectAsks(win);
  type('promote-name-input', 'Restart the spooler');
  expectClosesFreely(win);
  fireEvent.click(screen.getByTestId('promote-owner-scope-partner'));
  await expectAsks(win);
});

it('stays while it saves, keeps the text after a refusal, and asks nothing after the save', async () => {
  let settle!: { ok: (v: unknown) => void; no: (e: unknown) => void };
  api.promoteScriptProposal.mockImplementation(() => new Promise((ok, no) => { settle = { ok, no }; }));
  onClose.mockClear();
  const { rerender } = render(<SaveProposalToLibraryDialog proposalId="p1" goal="g" onClose={onClose} />);
  type('promote-description-input', 'For the front desk');
  fireEvent.click(screen.getByTestId('promote-submit'));
  fireEvent.click(screen.getByTestId('promote-submit'));
  expect(api.promoteScriptProposal).toHaveBeenCalledTimes(1);
  expectStays(win);
  await act(async () => settle.no(new ActionError('denied', 403, 'forbidden')));
  expect(screen.getByTestId('promote-description-input')).toHaveValue('For the front desk');
  expect(pageAsks()).toBe(true);
  fireEvent.click(screen.getByTestId('promote-submit'));
  await act(async () => settle.ok({ scriptId: 's1', versionId: 'v1' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  rerender(<></>);
  expect(pageAsks()).toBe(false);
});
