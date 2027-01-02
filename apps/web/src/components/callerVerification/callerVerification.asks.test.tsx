import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import * as api from '@/lib/api/callerVerification';
import { ActionError } from '@/lib/runAction';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import { useAuthStore } from '@/stores/auth';
import { ContactVerificationDrawer } from './ContactVerificationDrawer';
import { CONTACT, history, methods, ORG, row, USER } from './testFixtures';
import { VerifyCallerModal } from './VerifyCallerModal';

vi.mock('@/lib/api/callerVerification', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/callerVerification')>()),
  contactHistory: vi.fn(), fenceOverride: vi.fn(), methodsForContact: vi.fn(), startVerification: vi.fn(),
  getVerification: vi.fn(), attestVerification: vi.fn(),
}));

const callback = { ...row, method: 'callback_attestation' as const, secrets: undefined, destinationRedacted: null };
const NOTE = 'Called the mobile on file and confirmed the request';
const onClose = vi.fn();
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: USER, email: 't@example.com', name: 'Tech' } as never });
  vi.mocked(api.contactHistory).mockResolvedValue({ ...history, fencedUntil: '2026-09-20T12:00:00Z' });
  vi.mocked(api.methodsForContact).mockResolvedValue(methods);
  vi.mocked(api.startVerification).mockResolvedValue(callback);
  vi.mocked(api.getVerification).mockResolvedValue(callback);
});

const modal = { named: 'Verify caller', onClose, cancel: () => screen.getByRole('button', { name: 'Close' }) };
const openModal = async () => {
  render(<VerifyCallerModal orgId={ORG} initialContactId={CONTACT} lockContact onClose={onClose} />);
  fireEvent.click(await screen.findByTestId('cv-method-callback_attestation'));
};
const startCallback = async () => {
  await openModal();
  await act(async () => { fireEvent.click(screen.getByTestId('cv-start')); });
};

it('asks before the note of a callback is lost, not before one was typed', async () => {
  await startCallback();
  expectClosesFreely(modal);
  type('cv-attest-note', NOTE);
  await expectAsks(modal);
});

it('the window stays while a verification starts, and can be closed after a refusal', async () => {
  let refuse!: (e: Error) => void;
  vi.mocked(api.startVerification).mockReturnValue(new Promise((_, no) => { refuse = no; }));
  await openModal();
  fireEvent.click(screen.getByTestId('cv-start'));
  expectStays(modal);
  await act(async () => { refuse(new ActionError('Rate limited', 429)); });
  expectClosesFreely(modal);
});

it('a refused note stays; an attested one is asked about no more', async () => {
  vi.mocked(api.attestVerification).mockRejectedValueOnce(new ActionError('no', 500));
  await startCallback();
  type('cv-attest-note', NOTE);
  await act(async () => { fireEvent.click(screen.getByTestId('cv-attest')); });
  expect(screen.getByTestId('cv-attest-note')).toHaveValue(NOTE);
  expect(pageAsks()).toBe(true);
  vi.mocked(api.attestVerification).mockResolvedValue({ ...callback, status: 'verified' });
  await act(async () => { fireEvent.click(screen.getByTestId('cv-attest')); });
  expectClosesFreely(modal);
  // Another attempt starts without the old note.
  fireEvent.click(screen.getByTestId('cv-again'));
  expect(await screen.findByTestId('cv-start')).toBeInTheDocument();
  expect(pageAsks()).toBe(false);
});

const drawer = { named: /Ada/, onClose };
const openFence = async () => {
  render(<ContactVerificationDrawer orgId={ORG} contactId={CONTACT} contactName="Ada" onClose={onClose} />);
  fireEvent.click(await screen.findByTestId('cv-fence-open'));
};

it('asks before the reason for lifting a block is lost, and no more once it was taken', async () => {
  await openFence();
  expectClosesFreely(drawer);
  type('cv-fence-reason', NOTE);
  await expectAsks(drawer);
  onClose.mockClear();
  vi.mocked(api.fenceOverride).mockResolvedValue({ ok: true });
  await act(async () => { fireEvent.click(screen.getByTestId('cv-fence-submit')); });
  expectClosesFreely(drawer);
});

it('a reload that fails does not cost the reason', async () => {
  await openFence();
  type('cv-fence-reason', NOTE);
  vi.mocked(api.contactHistory).mockRejectedValueOnce(new Error('down'));
  // Closing the verification window reads the drawer again.
  fireEvent.click(screen.getByTestId('cv-drawer-verify'));
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog', { name: 'Verify caller' }), { key: 'Escape' }); });
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.getByTestId('cv-fence-reason')).toHaveValue(NOTE));
});
