import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';

const auth = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', () => ({ ...auth, registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import CisRemediationDecision from './CisRemediationDecision';

it('asks before a typed note is lost, stays while it is sent, and keeps it after a failure', async () => {
  const onClose = vi.fn();
  render(<CisRemediationDecision decision={{ approved: false, remediations: [{ id: 'r1', checkId: '1.1.1', deviceId: 'd1', deviceHostname: 'host-01' } as never] }}
    onClose={onClose} onAnswered={() => {}} />);
  const win = { named: /^Reject/, onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
  const note = screen.getByTestId('cis-remediation-decision-note');
  expectClosesFreely(win);
  fireEvent.change(note, { target: { value: 'Breaks the scanner' } });
  let answer!: (r: unknown) => void;
  auth.fetchWithAuth.mockReturnValue(new Promise((r) => { answer = r; }));
  fireEvent.click(screen.getByTestId('cis-remediation-decision-confirm'));
  expectStays(win);
  await act(async () => answer({ ok: false, status: 500, json: async () => ({ error: 'no' }) }));
  expect(note).toHaveValue('Breaks the scanner');
  await expectAsks(win);
});

it('keeps the note when the approval of one request could not be queued: it waits for an approval again', async () => {
  const onClose = vi.fn();
  render(<CisRemediationDecision decision={{ approved: true, remediations: [{ id: 'r1', checkId: '1.1.1', deviceId: 'd1', deviceHostname: 'host-01' } as never] }}
    onClose={onClose} onAnswered={() => {}} />);
  auth.fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ approved: true, actionIds: [], failedActionIds: ['r1'] }) });
  fireEvent.change(screen.getByTestId('cis-remediation-decision-note'), { target: { value: 'Agreed in the change meeting' } });
  await act(async () => { fireEvent.click(screen.getByTestId('cis-remediation-decision-confirm')); });
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByTestId('cis-remediation-decision-note')).toHaveValue('Agreed in the change meeting');
});
