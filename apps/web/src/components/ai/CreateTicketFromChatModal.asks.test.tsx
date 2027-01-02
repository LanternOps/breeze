import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AiTicketDraft } from '@breeze/shared';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import CreateTicketFromChatModal from './CreateTicketFromChatModal';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

const draft = { subject: 'Outlook would not open', problemSummary: 'It would not open.', suggestedStatus: 'open', suggestedTimeMinutes: 15 } as AiTicketDraft;
const onClose = vi.fn();
const show = (busy = false) => <CreateTicketFromChatModal draft={draft} orgName={null} deviceHostname={null} busy={busy} onCancel={onClose} onSubmit={() => {}} />;
const win = { named: "Create ticket from conversation", onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
const problem = () => screen.getByLabelText('Problem');

it('asks before changed text is lost, not before the draft as Wisp wrote it', async () => {
  const view = render(show());
  expectClosesFreely(win);
  fireEvent.change(problem(), { target: { value: 'It closed right after the start.' } });
  view.rerender(show(true));
  expectStays(win);
  view.rerender(show());
  await expectAsks(win);
  expect(problem()).toHaveValue('It closed right after the start.');
});

it('asks nothing once the text is as it was', () => {
  render(show());
  fireEvent.change(problem(), { target: { value: 'x' } });
  fireEvent.change(problem(), { target: { value: draft.problemSummary } });
  expectClosesFreely(win);
});
