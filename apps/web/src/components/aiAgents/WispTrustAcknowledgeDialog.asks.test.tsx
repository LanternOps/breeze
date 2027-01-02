import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import type { ParsedWispAttempt } from '@/lib/wispTrustReport';
import WispTrustAcknowledgeDialog from './WispTrustAcknowledgeDialog';

vi.mock('@/lib/reauthTier', async (orig) => ({ ...(await orig<typeof import('@/lib/reauthTier')>()), discoverReauthTier: vi.fn(async () => 'totp') }));
const mint = vi.hoisted(() => ({ mintStepUpGrant: vi.fn() }));
vi.mock('@/lib/mfaStepUp', async (orig) => ({ ...(await orig<typeof import('@/lib/mfaStepUp')>()), ...mint }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const onClose = vi.fn();
const win = { named: "Acknowledge failures", onClose, cancel: () => screen.getByTestId('wisp-trust-ack-cancel') };
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(async () => {
  onClose.mockClear();
  render(<WispTrustAcknowledgeDialog open orgId="o1" opKey="x" opLabel="Restart" describe={() => 'Failed'} onClose={onClose} onChanged={() => {}} onAcknowledged={() => {}}
    attempts={[{ intentId: 'i1', kind: 'failed', adverseAt: '2026-10-01T00:00:00Z' } as unknown as ParsedWispAttempt]} />);
  await screen.findByTestId('wisp-trust-ack-code');
});

it('asks before the typed reason is lost, not for a code of six digits', async () => {
  type('wisp-trust-ack-code', '123456');
  expectClosesFreely(win);
  type('wisp-trust-ack-reason', 'The spooler was replaced.');
  await expectAsks(win);
});

it('stays on the way, and keeps the reason when the code was refused', async () => {
  let refuse!: (e: Error) => void;
  mint.mintStepUpGrant.mockReturnValue(new Promise((_, no) => { refuse = no; }));
  type('wisp-trust-ack-code', '123456');
  type('wisp-trust-ack-reason', 'The spooler was replaced.');
  fireEvent.click(screen.getByTestId('wisp-trust-ack-confirm'));
  expectStays(win);
  await act(async () => { refuse(new Error('down')); });
  expect(screen.getByTestId('wisp-trust-ack-reason')).toHaveValue('The spooler was replaced.');
  await expectAsks(win);
});
