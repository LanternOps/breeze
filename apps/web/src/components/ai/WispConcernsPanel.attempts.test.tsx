import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WISP_WITHDRAWAL_REASONS } from '@breeze/shared';

const api = vi.hoisted(() => ({
  listWispConcerns: vi.fn(),
  snoozeWispConcern: vi.fn(),
  dismissWispConcern: vi.fn(),
  resolveWispConcern: vi.fn(),
  feedbackWispConcern: vi.fn(),
}));
const wire = vi.hoisted(() => ({ needsYouCount: null as unknown }));
// The panel reads through loadWispConcerns (concerns + the server's count, #12946); these cases drive the list.
vi.mock('../../lib/wispConcernsApi', () => ({
  ...api,
  loadWispConcerns: async (...a: unknown[]) => ({ concerns: await api.listWispConcerns(...a), needsYouCount: wire.needsYouCount }),
}));
vi.mock('../wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: (sel: (s: unknown) => unknown) => sel({ wisp: null }) }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { WispConcernsPanel } from './WispConcernsPanel';

// #12956 W03b (plan D11): what a card says about a proposal Wisp's policy decided.

const INT1 = '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01';
const LABEL = 'Restart service "Spooler" on KIOSK-01';
const concern = (extra: Record<string, unknown> = {}) => ({
  id: 'a', partnerId: 'p', orgId: 'o', subject: { kind: 'ticket', id: 'ta' }, summary: 'Summary a',
  severity: 'high', status: 'open', evidence: {}, outcome: null, signature: null, childConcernIds: [],
  approvalIntentId: INT1, createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  updatedAt: '2026-10-01T00:00:00Z', resolvedAt: null, ...extra,
});
const proposal = (extra: Record<string, unknown> = {}) => ({
  intentId: INT1, state: 'awaiting_approval', actionName: 'manage_services',
  targetSummary: 'manage_services(deviceId=6eae0f70-0000-4000-8000-000000000000, action=restart, serviceName=Spooler)',
  actionLabel: LABEL, decidedBy: 'policy', refusal: null, at: '2026-12-01T08:00:00.000Z', ...extra,
});
const attempt = (phase: string, reason: string | null = null) => ({ phase, reason });
const mount = async (state: string, att: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => {
  api.listWispConcerns.mockResolvedValue([concern({ proposal: proposal({ state, attempt: att, ...extra }) })]);
  render(<WispConcernsPanel grantId="g1" threadId="t1" />);
  await screen.findAllByTestId('wisp-concern-row');
};
const text = () => screen.getByTestId('wisp-concern-proposal-text-a').textContent ?? '';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** No key, no operation key, no id, no `snake_case` or `a:b` code: text for a person. */
const expectPersonText = (s: string) => {
  expect(s).not.toMatch(/wispConcerns\.|wisp\.settings\./);
  expect(s).not.toMatch(/manage_services|restart:/);
  expect(s).not.toMatch(UUID);
  expect(s).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  expect(s).not.toMatch(/\b[a-z]+:[a-z_]+\b/);
};

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
});

describe('WispConcernsPanel: what Wisp did on its own under a policy (#12956 W03b)', () => {
  it.each(['authorized', 'sent'])('%s, with no device result yet: handled by Wisp under your policy, in progress; nothing to approve', async (phase) => {
    await mount('accepted', attempt(phase));
    expect(text()).toBe('Handled by Wisp under your policy, in progress.');
    expect(screen.getByTestId('wisp-concern-proposal-a')).toHaveAttribute('data-attempt', phase);
    expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
    expect(screen.queryByTestId('wisp-concern-verification-a')).toBeNull();
    expectPersonText(text());
  });

  it('a device-confirmed policy restart says Wisp did it on its own, then the verification', async () => {
    await mount('done', attempt('sent'), { verification: 'checking' });
    expect(text()).toBe(`Wisp did this on its own under your policy: ${LABEL}. Checking whether it held.`);
    expect(screen.getByTestId('wisp-concern-verification-a')).toHaveAttribute('data-verification', 'checking');
    expectPersonText(text());
  });

  it.each(['held', 'did_not_hold', 'unknown', 'not_checked'])('a confirmed policy restart with verification %s is said in words', async (verification) => {
    await mount('done', attempt('sent'), { verification });
    expect(text()).toMatch(/on its own under your policy/);
    expectPersonText(text());
  });

  it('a policy restart the device reported as failed says it failed, never that it was done', async () => {
    await mount('failed', attempt('sent'));
    expect(text()).toBe(`Wisp tried this under your policy and it failed: ${LABEL}.`);
    expect(text()).not.toMatch(/did this/);
  });

  it.each(['done', 'failed', 'accepted'])('could not confirm (%s): says so and that unattended restarts are paused; never "did this", no verification, no approval', async (state) => {
    await mount(state, attempt('unconfirmed'), { verification: state === 'done' ? 'held' : null });
    expect(text()).toBe(`Wisp could not confirm whether this ran: ${LABEL}. Unattended restarts are paused here until someone reviews it.`);
    expect(text()).not.toMatch(/did this|restarted|held/i);
    expect(screen.queryByTestId('wisp-concern-verification-a')).toBeNull();
    expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
    expect(screen.getByTestId('wisp-concern-proposal-a')).toHaveAttribute('data-attempt', 'unconfirmed');
    expectPersonText(text());
  });

  it('not sent: the device could not be reached, so nothing was sent', async () => {
    await mount('not_run', attempt('not_sent'), { notRun: 'not_sent' });
    expect(text()).toBe(`Wisp did not do this: ${LABEL}. The device could not be reached, so nothing was sent.`);
    expectPersonText(text());
  });

  it('withdrawn: says why in words for every reason the wire can carry, never the reason itself', async () => {
    const seen = new Set<string>();
    for (const reason of WISP_WITHDRAWAL_REASONS) {
      await mount('not_run', attempt('withdrawn', reason), { notRun: 'withdrawn' });
      expect(text().startsWith(`Wisp did not do this: ${LABEL}. `)).toBe(true);
      expect(text().length).toBeGreaterThan(`Wisp did not do this: ${LABEL}. `.length + 10);
      expectPersonText(text());
      expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
      seen.add(text());
      cleanup();
    }
    // Many reasons share a sentence; the kinds a person acts on differently do not.
    expect(seen.size).toBeGreaterThan(15);
  });

  it('a withdrawn attempt whose reason this build does not know still says it was not done', async () => {
    await mount('not_run', attempt('withdrawn', 'cosmic_rays'), { notRun: 'withdrawn' });
    expect(text()).toMatch(/^Wisp did not do this: /);
    expect(text()).not.toContain('cosmic_rays');
    expectPersonText(text());
  });

  it('an older API sends no attempt: the card says what its state says, as before', async () => {
    await mount('accepted', null);
    expect(text()).toBe(`Approved, running: ${LABEL}`);
    expect(screen.getByTestId('wisp-concern-proposal-a')).not.toHaveAttribute('data-attempt');
  });

  it('a person-approved proposal is unchanged by this wave', async () => {
    await mount('done', null, { decidedBy: 'person', verification: 'held' });
    expect(text()).toBe(`Wisp did this: ${LABEL}. It held.`);
  });

  it('Review approval appears only while a person is asked, and never beside an attempt', async () => {
    await mount('awaiting_approval', null);
    expect(screen.getByTestId('wisp-concern-approval-a')).toBeInTheDocument();
    cleanup();
    await mount('awaiting_approval', attempt('authorized'));
    expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
  });
});
