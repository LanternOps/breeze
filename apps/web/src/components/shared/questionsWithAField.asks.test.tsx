/**
 * Questions with a text field whose component opens and closes them itself: no
 * `onClose` of a test hears of it, so this looks at the window.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { pageAsks } from '@/lib/__tests__/windowAsks';

const auth = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((pick: (s: unknown) => unknown) => pick({ user: undefined, tokens: null }), { getState: () => ({ tokens: null }) }),
}));
vi.mock('../../stores/auth', () => auth);
vi.mock('./Toast', () => ({ showToast: vi.fn() }));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', () => nav);
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: undefined, can: () => true }) }));
vi.mock('../../stores/featuresStore', () => ({ useAiOperatorTasksGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('@/lib/siteLimit', () => ({ useSiteLimit: () => 'none', useCloseWhenSiteLimited: () => {} }));
vi.mock('@/lib/useEmailConfigured', () => ({ useEmailConfigured: () => true }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }) }));
const trust = vi.hoisted(() => ({
  pageTrustAccessRequests: vi.fn(), approveTrustAccessRequest: vi.fn(), denyTrustAccessRequest: vi.fn(), revokeTrustAccessGrant: vi.fn(), resendTrustAccessGrant: vi.fn(),
}));
vi.mock('@/lib/api/trustPageAccess', () => trust);

import { showToast } from './Toast';
import { DelegateToOperatorButton } from '../aiOperator/DelegateToOperatorButton';
import EdrActionButtons from '../devices/EdrActionButtons';
import AgentCircuitNotice from '../settings/aiAgents/AgentCircuitNotice';
import AiAgentGraduationPanel from '../settings/AiAgentGraduationPanel';
import TrustAccessSection from '../trustCenter/TrustAccessSection';

const res = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => body }) as Response;
const question = () => screen.queryByTestId('settings-discard-dialog');
let answer!: (r: Response) => void;
const reads = vi.fn((_url: string): unknown => ({ data: [] }));
beforeEach(() => {
  vi.clearAllMocks();
  auth.fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
    (init?.method === 'POST' ? new Promise((r) => { answer = r; }) : Promise.resolve(res(reads(url)))));
});

interface Asked { openIt: () => Promise<unknown>; field: string; confirm: string; prefilled?: string }
const field = (id: string) => screen.queryByTestId(id) as HTMLInputElement | null;
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const ways = (id: string): [string, () => void][] => {
  const panel = () => field(id)!.closest<HTMLElement>('[role="dialog"]')!;
  return [
    ['Escape', () => fireEvent.keyDown(panel(), { key: 'Escape' })],
    ['a press beside', () => fireEvent.click(panel().parentElement!)],
    ['Cancel', () => fireEvent.click([...panel().querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!)],
  ];
};

/** Free while untouched, asks with text, stays while it is sent, and keeps the text after a refusal. */
async function expectAsksItself({ openIt, field: id, confirm, prefilled = '' }: Asked, typed: string) {
  expect(pageAsks()).toBe(false);
  for (const [name, go] of await openIt().then(() => ways(id))) {
    if (!field(id)) await openIt();
    expect(field(id)).toHaveValue(prefilled);
    expect(pageAsks()).toBe(false);
    go();
    expect(field(id), `${name} closes`).toBeNull();
  }
  await openIt();
  type(id, typed);
  for (const [name, go] of ways(id)) {
    go();
    expect(question(), `${name} asks`).not.toBeNull();
    fireEvent.keyDown(question()!, { key: 'Escape' });
    await waitFor(() => expect(question()).toBeNull());
    expect(field(id)).toHaveValue(typed);
  }
  expect(pageAsks()).toBe(true);
  ways(id)[2]![1]();
  await act(async () => { fireEvent.click(screen.getByTestId('settings-discard-confirm')); });
  expect(field(id)).toBeNull();
  expect(pageAsks()).toBe(false);

  await openIt();
  expect(field(id)).toHaveValue(prefilled);
  type(id, typed);
  await act(async () => { fireEvent.click(screen.getByTestId(confirm)); });
  for (const [name, go] of ways(id)) {
    go();
    expect(question(), `${name} asks nothing`).toBeNull();
    expect(field(id), `${name} closes nothing`).not.toBeNull();
  }
  await act(async () => answer(res({ error: 'no' }, 500)));
  expect(field(id)).toHaveValue(typed);
  expect(pageAsks()).toBe(true);
}
/** Sends it again; this time the server takes it. */
async function accept({ field: id, confirm }: Asked, body: unknown) {
  await act(async () => { fireEvent.click(screen.getByTestId(confirm)); });
  await act(async () => answer(res(body)));
  await waitFor(() => expect(field(id)).toBeNull());
  expect(question()).toBeNull();
  expect(pageAsks()).toBe(false);
}
/** The question stands under the amber "Discard?": no icon, the normal main button. */
const looksNeutral = (confirm: string) => {
  const button = screen.getByTestId(confirm);
  expect(button).toHaveClass('bg-primary');
  expect(button.closest('[role="dialog"]')!.querySelector('svg')).toBeNull();
};
const press = async (id: string) => fireEvent.click(await screen.findByTestId(id));

describe('a question with a text field asks before the text is lost', () => {
  it('the reason for isolating a device', async () => {
    render(<EdrActionButtons deviceName="host-01" onActionTaken={() => {}}
      endpoint={{ id: 'ep-1', provider: 'bitdefender', actions: [{ action: 'isolate', available: true, reason: null }] } as never} />);
    const asked = { openIt: () => press('edr-action-isolate'), field: 'edr-action-reason', confirm: 'edr-action-confirm' };
    await expectAsksItself(asked, 'Ransomware');
    await accept(asked, { success: true, data: [] });
  });

  // The window stays while the outcome may still be changed, and what stands behind it is read again.
  const edr = async (body: unknown, status: number) => {
    const onActionTaken = vi.fn();
    render(<EdrActionButtons deviceName="host-01" onActionTaken={onActionTaken}
      endpoint={{ id: 'ep-1', provider: 'bitdefender', actions: [{ action: 'isolate', available: true, reason: null }] } as never} />);
    await press('edr-action-isolate');
    type('edr-action-reason', 'Ransomware');
    await act(async () => { fireEvent.click(screen.getByTestId('edr-action-confirm')); });
    await act(async () => answer(res(body, status)));
    return onActionTaken;
  };
  it.each(['action_in_progress', 'action_recently_requested'])('goes when the isolation is there already: %s', async (code) => {
    const onActionTaken = await edr({ error: 'busy', code, data: [] }, 409);
    expect(onActionTaken).toHaveBeenCalledTimes(1);
    expect(field('edr-action-reason')).toBeNull();
    expect(pageAsks()).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
  });
  it('stays when nobody knows whether the isolation was requested, and the device behind it is read again', async () => {
    const onActionTaken = await edr({ error: 'no' }, 502);
    expect(field('edr-action-reason')).toHaveValue('Ransomware');
    expect(onActionTaken).toHaveBeenCalledTimes(1);
  });
  it('stays after a plain refusal and reads nothing', async () => {
    const onActionTaken = await edr({ error: 'no' }, 403);
    expect(field('edr-action-reason')).toHaveValue('Ransomware');
    expect(onActionTaken).not.toHaveBeenCalled();
  });

  it('the reason for the reset of a circuit', async () => {
    const circuit = { orgId: 'org-1', orgName: 'Acme', openedAt: null, openedReason: null, consecutiveFailures: 3 };
    render(<AgentCircuitNotice agentId="a1" agentName="Patch agent" openCircuits={[circuit as never]} selectedOrgId={null} onUnauthorized={() => {}} onReset={() => {}} />);
    const asked = { openIt: () => press('ai-agent-circuit-reset-a1-org-1'), field: 'ai-agent-circuit-reset-reason', confirm: 'ai-agent-circuit-reset-confirm' };
    await expectAsksItself(asked, 'The key was renewed');
    looksNeutral(asked.confirm);
    await accept(asked, { success: true });
  });

  const KEY = 'manage_devices:restart_device';
  const showGrant = () => {
    const seen = { executed: 4, verified: 2, sweepVerified: 1, sweepExecuted: 1, failed: 3, recurred: 7, firstVerifiedAt: null };
    reads.mockImplementation((url) => (url.startsWith('/ai/agents/graduation') ? {
      version: 1, agentId: 'a1', ownerScope: 'organization', actOpReliability: [], promoteThreshold: 20, policyDecideEnabled: true,
      rows: [{ opKey: KEY, namespace: 'policy_key', state: 'promoted', window: seen, blockedReason: null, promotedAt: null, demotedAt: null, demoteReason: null }],
    } : { data: [] }));
    render(<AiAgentGraduationPanel orgId="org-1" kind="patch" isPartnerScope={false} />);
  };
  const grantReads = () => auth.fetchWithAuth.mock.calls.filter(([url, init]) => url.startsWith('/ai/agents/graduation?') && !init).length;
  it.each([
    ['already_revoked', 409, true], ['already_demoted', 409, true], ['no_promoted_grant', 404, true],
    ['ambiguous_op_key', 409, false], ['broken', 500, false],
  ])('the question about a grant after %s', async (error, status, goes) => {
    showGrant();
    await press(`ai-agent-graduation-revoke-${KEY}`);
    type('ai-agent-graduation-revoke-reason', 'The customer asked for it');
    const before = grantReads();
    await act(async () => { fireEvent.click(screen.getByTestId('ai-agent-graduation-revoke-confirm')); });
    await act(async () => answer(res({ error }, status)));
    if (goes) expect(field('ai-agent-graduation-revoke-reason')).toBeNull();
    else expect(field('ai-agent-graduation-revoke-reason')).toHaveValue('The customer asked for it');
    expect(pageAsks()).toBe(!goes);
    // "broken" may have happened all the same.
    expect(grantReads() - before).toBe(error === 'ambiguous_op_key' ? 0 : 1);
    reads.mockImplementation(() => ({ data: [] }));
  });
  it('the reason for taking a grant away', async () => {
    showGrant();
    const asked = { openIt: () => press(`ai-agent-graduation-revoke-${KEY}`), field: 'ai-agent-graduation-revoke-reason', confirm: 'ai-agent-graduation-revoke-confirm' };
    await expectAsksItself(asked, 'The customer asked for it');
    await accept(asked, { revoked: true, orgAgentId: 'a1', state: 'demoted' });
    reads.mockImplementation(() => ({ data: [] }));
  });

  it('the service for Wisp, not the one it was opened with; it goes to the task without a question', async () => {
    const view = (service: string) => (
      <DelegateToOperatorButton orgId="org-1" deviceId="d1" deviceLabel="host-01" source={{ kind: 'device', id: 'd1' }} defaultServiceName={service} />
    );
    const { rerender } = render(view('Spooler'));
    const asked = { openIt: () => press('delegate-to-operator'), field: 'delegate-to-operator-service', confirm: 'delegate-to-operator-confirm', prefilled: 'Spooler' };
    await expectAsksItself(asked, 'W32Time');
    looksNeutral(asked.confirm);
    // The alert behind it is read again: the field keeps its text, and that is still what was typed.
    rerender(view('W32Time'));
    expect(pageAsks()).toBe(true);
    nav.navigateTo.mockImplementation(async () => { expect(pageAsks()).toBe(false); });
    await accept(asked, { taskId: 't1' });
    expect(nav.navigateTo).toHaveBeenCalledWith('/operator/tasks/t1');
  });
});

const request = (id: string, status = 'pending_approval') => ({
  id, status, requesterEmail: 'r1@example.com', requesterName: 'R', requesterCompany: 'Example', purpose: 'x', ndaAccepted: false,
  createdAt: '2026-10-17T10:00:00.000Z', emailVerifiedAt: null, decidedAt: null, decisionNote: null, grantExpiresAt: null, revokedAt: null, downloadCount: 0,
  lastDownloadedAt: null, grantedDocumentIds: [], expiresAt: null, expired: false,
});
const verb = async (name: string, id = 'r1') => {
  // Approve stands beside the menu, in the table and in the cards of a phone.
  if (name === 'approve') return fireEvent.click((await screen.findAllByTestId(`trust-access-inline-approve-${id}`))[0]!);
  fireEvent.click((await screen.findAllByTestId(`trust-access-menu-${id}`))[0]!);
  await press(`trust-access-action-${name}-${id}`);
};
/** A note for r1, and its question closed again. */
const holdNote = async () => {
  await verb('deny');
  fireEvent.change(await screen.findByTestId('trust-access-deny-note'), { target: { value: 'Sign first' } });
  ways('trust-access-deny-note')[2]![1]();
  expect(pageAsks()).toBe(true);
};
const showTrust = () => render(<TrustAccessSection orgId="o1" orgFetch={vi.fn() as never} canWrite onReload={async () => {}}
  state={{ page: { id: 'pg', publishedAt: null, publicationRevision: 5, ndaText: null, accessRequestCreatesTicket: false }, documents: [] } as never} />);

it('breaks a long name of a computer or a customer: nothing runs out of the window', async () => {
  render(<DelegateToOperatorButton orgId="org-1" orgLabel="Acme" deviceId="d1" deviceLabel={'h'.repeat(49)} source={{ kind: 'device', id: 'd1' }} />);
  await press('delegate-to-operator');
  expect(screen.getByText('h'.repeat(49)).className).toContain('[overflow-wrap:anywhere]');
  expect(screen.getByText('Acme').className).toContain('[overflow-wrap:anywhere]');
});

describe('a held note goes once its request is settled', () => {
  const list = (...requests: unknown[]) => trust.pageTrustAccessRequests.mockResolvedValue({ total: requests.length, requests });
  beforeEach(() => { window.location.hash = ''; list(request('r1'), request('r2')); });

  it('by an approval', async () => {
    showTrust();
    await holdNote();
    trust.approveTrustAccessRequest.mockResolvedValue(res({ data: {} }));
    await act(async () => { await verb('approve'); });
    await waitFor(() => expect(pageAsks()).toBe(false));
  });
  it('not by an approval that the server refused for another reason', async () => {
    showTrust();
    await holdNote();
    trust.approveTrustAccessRequest.mockResolvedValue(res({ error: 'no', code: 'NO_GATED_DOCUMENTS' }, 422));
    await act(async () => { await verb('approve'); });
    expect(pageAsks()).toBe(true);
  });
  it.each([
    ['is approved', [request('r1', 'approved'), request('r2')]],
    ['is not in the whole list any more', [request('r2')]],
  ])('by somebody else: the next read says that it %s', async (_name, after) => {
    showTrust();
    await holdNote();
    list(...after);
    trust.approveTrustAccessRequest.mockResolvedValue(res({ data: {} }));
    await act(async () => { await verb('approve', 'r2'); });
    await waitFor(() => expect(pageAsks()).toBe(false));
  });
  it('by an approval whose answer was lost: the list is read again', async () => {
    showTrust();
    await holdNote();
    list(request('r1', 'approved'), request('r2'));
    trust.approveTrustAccessRequest.mockRejectedValue(new TypeError('offline'));
    await act(async () => { await verb('approve'); });
    await waitFor(() => expect(pageAsks()).toBe(false));
  });
  it.each([['pending_approval', false], ['pending_verification', true]])(
    'with the filter "awaiting your decision", a request noted as %s that is missing there', async (status, asks) => {
      list(request('r1', status), request('r2'));
      showTrust();
      await holdNote();
      list(request('r2'));
      const before = trust.pageTrustAccessRequests.mock.calls.length;
      fireEvent.click(screen.getByTestId('trust-access-filter-quick-pending_approval'));
      await waitFor(() => expect(trust.pageTrustAccessRequests.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(screen.queryByTestId('trust-access-table-row-r1')).toBeNull());
      expect(pageAsks()).toBe(asks);
    });
  it('not while it is only on another page of the list', async () => {
    showTrust();
    await holdNote();
    trust.pageTrustAccessRequests.mockResolvedValue({ total: 90, requests: [request('r2')] });
    trust.approveTrustAccessRequest.mockResolvedValue(res({ data: {} }));
    const before = trust.pageTrustAccessRequests.mock.calls.length;
    await act(async () => { await verb('approve', 'r2'); });
    await waitFor(() => expect(trust.pageTrustAccessRequests.mock.calls.length).toBeGreaterThan(before));
    expect(pageAsks()).toBe(true);
  });
});

it('the note of a denied request stays for the same request: closing asks nothing, leaving the page does', async () => {
  trust.pageTrustAccessRequests.mockResolvedValue({ total: 1, requests: [request('r1')] });
  showTrust();
  const id = 'trust-access-deny-note';
  const openIt = async () => { await verb('deny'); await screen.findByTestId(id); };
  await openIt();
  expect(pageAsks()).toBe(false);
  type(id, 'Sign first');
  expect(pageAsks()).toBe(true);
  ways(id)[0]![1]();
  expect(question()).toBeNull();
  expect(field(id)).toBeNull();
  // The note is still held, so the page still asks.
  expect(pageAsks()).toBe(true);
  await openIt();
  expect(field(id)).toHaveValue('Sign first');
  trust.denyTrustAccessRequest.mockResolvedValueOnce(res({ error: 'no' }, 500)).mockResolvedValueOnce(res({ data: {} }));
  await act(async () => { fireEvent.click(screen.getByTestId('trust-access-deny-confirm')); });
  expect(pageAsks()).toBe(true);
  await openIt();
  await act(async () => { fireEvent.click(screen.getByTestId('trust-access-deny-confirm')); });
  expect(pageAsks()).toBe(false);
});
