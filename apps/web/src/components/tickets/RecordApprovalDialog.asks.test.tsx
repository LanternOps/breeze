import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import RecordApprovalDialog, { type RecordableRequest } from './RecordApprovalDialog';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const request = { id: 'r1', revision: 3, trigger: 'budget', requestedExtensionMinutes: 60, requestedExtensionAmount: null, currencyCode: null } as RecordableRequest;
const onClose = vi.fn();
const show = (open = true) => <RecordApprovalDialog open={open} request={request} onClose={onClose} onRecorded={() => {}} />;
const win = { named: "Record the customer's decision", onClose, cancel: () => screen.getByTestId('record-approval-cancel') };
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(() => onClose.mockClear());

it('asks before a typed note is lost, and holds nothing while closed', async () => {
  const view = render(show());
  expectClosesFreely(win);
  type('record-approval-note', 'Agreed on the phone.');
  await expectAsks(win);
  view.rerender(show(false));
  expect(pageAsks()).toBe(false);
});

it('stays while it is recorded, and keeps the text after a refusal', async () => {
  let answer!: (r: Response) => void;
  vi.mocked(fetchWithAuth).mockReturnValue(new Promise((r) => { answer = r; }));
  render(show());
  type('record-approval-reference', 'Call');
  type('record-approval-signer-name', 'Pat');
  fireEvent.click(screen.getByTestId('record-approval-submit'));
  expectStays(win);
  await act(async () => { answer({ ok: false, status: 500, json: async () => ({ error: 'no' }) } as Response); });
  expect(screen.getByTestId('record-approval-reference')).toHaveValue('Call');
  await expectAsks(win);
});
