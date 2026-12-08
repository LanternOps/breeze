import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  mintStepUpGrant: vi.fn(),
  showToast: vi.fn(),
  claims: { status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } } as Record<string, unknown>,
}));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: h.fetchWithAuth }));
vi.mock('@/lib/mfaStepUp', () => ({
  mintStepUpGrant: h.mintStepUpGrant,
  StepUpMintError: class StepUpMintError extends Error {
    constructor(readonly code: string, message: string) { super(message); }
  },
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: h.showToast }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => h.claims }));

import WispGrantStepUpModal from './WispGrantStepUpModal';

// #12956 W03b (plan D10): raising the level is preview -> step-up -> refresh,
// asked for at the moment of the action, with the level in the snapshot hash.

const HASH = 'a'.repeat(64);
const res = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const grantDto = (extra: Record<string, unknown> = {}) => ({
  id: 'g-1', orgId: 'org-1', status: 'active', assessmentAutonomy: 'act_within_policy', ...extra,
});
const threadBody = (level: string) => ({
  data: {
    thread: { id: 't-1', grantId: 'g-1', partnerId: 'p-1', summary: '', focusOrgId: null },
    focusOrgName: null,
    grant: {
      id: 'g-1', status: 'active', orgId: 'org-1', expiresAt: '2027-01-01T00:00:00.000Z', budgetCentsPerDay: 200, floorTickMinutes: 30,
      assessmentAutonomy: level, assessmentAutonomySelectable: ['record_only', 'ask', 'act_within_policy'],
    },
    wideningAvailable: false,
  },
});

type Route = (url: string, init?: RequestInit) => Response | undefined;
function routes(extra: Route = () => undefined) {
  h.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const hit = extra(url, init);
    if (hit) return hit;
    if (url === '/users/me') return res({ mfaMethod: 'totp' });
    if (url === '/auth/passkeys') return res([]);
    if (url.startsWith('/wisp/grants/preview')) return res({ ceilingHash: HASH });
    if (url === '/wisp/grants/g-1/refresh') return res(grantDto());
    if (url.startsWith('/wisp/thread')) return res(threadBody('act_within_policy'));
    return res({}, 404);
  });
}
const calls = (prefix: string) => h.fetchWithAuth.mock.calls.filter(([u]) => String(u).startsWith(prefix));
async function confirmWithCode() {
  const code = await screen.findByTestId('wisp-stepup-code');
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('wisp-grant-confirm'));
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const raise = { grantId: 'g-1', orgId: 'org-1', assessmentAutonomy: 'act_within_policy' as const };

describe('WispGrantStepUpModal: raising the level to "act within policy" (W03b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.claims = { status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } };
    h.mintStepUpGrant.mockResolvedValue('su-1');
    routes();
  });

  it('previews with the level (so the proof binds to it), mints a wisp_grant step-up, then refreshes with the level', async () => {
    const onGranted = vi.fn();
    render(<WispGrantStepUpModal open defaultOrgId="org-1" refresh={raise} onClose={vi.fn()} onGranted={onGranted} />);
    expect(screen.getAllByText('Let Wisp act within policy').length).toBeGreaterThan(0);
    expect(screen.getByTestId('wisp-grant-acting-explain')).toHaveTextContent('two people have promoted that kind of restart');
    // Nothing is sent before the person confirms.
    await settle();
    expect(calls('/wisp/grants/preview')).toHaveLength(0);
    await confirmWithCode();
    await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1));
    expect(calls('/wisp/grants/preview')[0]![0]).toBe('/wisp/grants/preview?orgId=org-1&grantId=g-1&assessmentAutonomy=act_within_policy');
    expect(h.mintStepUpGrant).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'wisp_grant',
      resource: { partnerId: 'p-1', orgId: 'org-1', requestedCeilingHash: HASH },
    }));
    const post = h.fetchWithAuth.mock.calls.find(([u]) => u === '/wisp/grants/g-1/refresh')!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ stepUpGrantId: 'su-1', assessmentAutonomy: 'act_within_policy' });
    expect(h.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Wisp may now act within your policy' }));
  });

  it('the thread read after the refresh carries the committed level to onGranted (it survives a reload)', async () => {
    const onGranted = vi.fn();
    const onRefreshed = vi.fn();
    render(<WispGrantStepUpModal open defaultOrgId="org-1" refresh={raise} onClose={vi.fn()} onGranted={onGranted} onRefreshed={onRefreshed} />);
    await confirmWithCode();
    await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1));
    expect(onGranted.mock.calls[0]![0]).toMatchObject({
      assessmentAutonomy: 'act_within_policy',
      assessmentAutonomySelectable: ['record_only', 'ask', 'act_within_policy'],
    });
    expect(onRefreshed).toHaveBeenCalledWith(expect.objectContaining({ assessmentAutonomy: 'act_within_policy' }));
  });

  it('an ordinary refresh does not name a level: the server keeps the one the grant has', async () => {
    const onGranted = vi.fn();
    render(<WispGrantStepUpModal open defaultOrgId="org-1" refresh={{ grantId: 'g-1', orgId: 'org-1' }} onClose={vi.fn()} onGranted={onGranted} />);
    await confirmWithCode();
    await waitFor(() => expect(onGranted).toHaveBeenCalledTimes(1));
    expect(calls('/wisp/grants/preview')[0]![0]).toBe('/wisp/grants/preview?orgId=org-1&grantId=g-1');
    const post = h.fetchWithAuth.mock.calls.find(([u]) => u === '/wisp/grants/g-1/refresh')!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ stepUpGrantId: 'su-1' });
  });

  it.each([
    ['step_up_unavailable', 409, /passkey or an authenticator app/],
    ['level_not_available', 400, /not switched on for this organization/],
    ['grant_changed', 409, /changed while you were confirming/],
  ])('a %s answer is said in the dialog in words, not toasted raw, and the spent code is cleared', async (code, status, words) => {
    routes((url, init) => (url === '/wisp/grants/g-1/refresh' && init?.method === 'POST'
      ? res({ error: 'server text with code ' + code, code }, status)
      : undefined));
    const onGranted = vi.fn();
    render(<WispGrantStepUpModal open defaultOrgId="org-1" refresh={raise} onClose={vi.fn()} onGranted={onGranted} />);
    await confirmWithCode();
    const alert = await screen.findByText(words);
    expect(alert.textContent).not.toMatch(/_/);
    expect(onGranted).not.toHaveBeenCalled();
    expect(h.showToast).not.toHaveBeenCalled();
    expect((screen.getByTestId('wisp-stepup-code') as HTMLInputElement).value).toBe('');
  });

  it('with two-factor off the person cannot confirm at all (no factor, no raise)', async () => {
    h.fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/users/me') return res({ mfaMethod: null });
      if (url === '/auth/passkeys') return res([]);
      return res({}, 404);
    });
    render(<WispGrantStepUpModal open defaultOrgId="org-1" refresh={raise} onClose={vi.fn()} onGranted={vi.fn()} />);
    await settle();
    expect((screen.getByTestId('wisp-grant-confirm') as HTMLButtonElement).disabled).toBe(true);
    expect(calls('/wisp/grants/preview')).toHaveLength(0);
  });
});
