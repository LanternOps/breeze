import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatsIn } from '@/testUtils/formatsIn';
import { CONCERN_PROPOSAL_STATES, PROPOSAL_VERIFICATION_STATES, WISP_PROPOSAL_REFUSAL_CODES } from '@breeze/shared';
import { installAstroClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';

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
// The real button is covered by WispTalkButton.test.tsx; here only what the card hands it.
vi.mock('../wisp/WispTalkButton', () => ({
  default: (props: Record<string, unknown>) => <button type="button" data-testid="wisp-concern-discuss" data-props={JSON.stringify(props)} />,
}));
// Discuss is offered only while the chat beside the cards is live on this grant.
const chat = vi.hoisted(() => ({ wisp: null as null | { grantId: string; status: string } }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: (sel: (s: unknown) => unknown) => sel({ wisp: chat.wisp }) }));
const showToast = vi.fn();
vi.mock('@/components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

const viewer = vi.hoisted(() => ({ grants: ['devices', 'tickets', 'alerts', 'sites', 'quotes', 'invoices', 'contracts', 'organizations'] }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => a === 'read' && viewer.grants.includes(r) }),
}));
const orgList = vi.hoisted(() => ({ loaded: true }));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (sel: (s: unknown) => unknown) => sel(!orgList.loaded ? { organizations: [], organizationsLoaded: false } : { organizationsLoaded: true, organizations: [{ id: 'o', name: 'Greenwood Dental' }, { id: 'o-2', name: 'Birch Legal' }] }),
}));

import { ActionError } from '@/lib/runAction';
import { WispConcernsPanel } from './WispConcernsPanel';

const concern = (id: string, severity: string, extra: Record<string, unknown> = {}) => ({
  id, partnerId: 'p', orgId: 'o', subject: { kind: 'ticket', id: 't' + id }, summary: 'Summary ' + id,
  severity, status: 'open', evidence: {}, outcome: null, signature: null, childConcernIds: [],
  approvalIntentId: null, createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  updatedAt: '2026-10-01T00:00:00Z', resolvedAt: null, ...extra,
});

const INT1 = '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01';
/** A proposal as the concern wire carries it (#12956 wave map C8). */
const proposal = (extra: Record<string, unknown> = {}) => ({
  intentId: INT1, state: 'awaiting_approval', actionName: 'manage_services', targetSummary: 'KIOSK-01',
  decidedBy: null, refusal: null, at: '2026-12-01T08:00:00.000Z', ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  wire.needsYouCount = null;
  chat.wisp = { grantId: 'g1', status: 'active' };
  api.listWispConcerns.mockResolvedValue([]);
  api.snoozeWispConcern.mockResolvedValue(undefined);
  api.dismissWispConcern.mockResolvedValue(undefined);
  api.resolveWispConcern.mockResolvedValue(undefined);
});

const mountWith = async (list: unknown[]) => {
  api.listWispConcerns.mockResolvedValue(list);
  render(<WispConcernsPanel grantId="g1" threadId="t1" />);
  await screen.findAllByTestId('wisp-concern-row');
};

const discussProps = (row: HTMLElement) => {
  const el = row.querySelector('[data-testid="wisp-concern-discuss"]');
  return el ? (JSON.parse(el.getAttribute('data-props') ?? '{}') as Record<string, unknown>) : null;
};

describe('WispConcernsPanel: Discuss brings a concern into the chat', () => {
  it("a live concern offers Discuss, aimed at the concern's subject with the concern as the draft", async () => {
    await mountWith([concern('a', 'high', { orgId: 'o-9', subject: { kind: 'device', id: 'dev-1' }, summary: 'FS-01: disk   almost\nfull' })]);
    expect(discussProps(screen.getByTestId('wisp-concern-row'))).toEqual({
      kind: 'device',
      id: 'dev-1',
      orgId: 'o-9',
      label: 'FS-01: disk almost full',
      draft: "Let's work on this concern: FS-01: disk almost full",
      text: 'Discuss',
      size: 'xs',
      align: 'left',
      // The panel offers Discuss only beside a chat live on this grant, and says so.
      grantLive: true,
      testId: 'wisp-concern-discuss-a',
    });
  });

  it('a customer concern targets the organization entity', async () => {
    await mountWith([concern('a', 'high', { subject: { kind: 'org', id: 'o-1' } })]);
    expect(discussProps(screen.getByTestId('wisp-concern-row'))).toMatchObject({ kind: 'organization', id: 'o-1' });
  });

  it('a long summary is cut at a word so the draft stays readable', async () => {
    const summary = `${'word '.repeat(100)}end`;
    await mountWith([concern('a', 'high', { summary })]);
    const label = discussProps(screen.getByTestId('wisp-concern-row'))!.label as string;
    expect(label.length).toBeLessThanOrEqual(241);
    expect(label.endsWith('word…')).toBe(true);
  });

  it('a summary with no spaces is cut between characters, never through one', async () => {
    await mountWith([concern('a', 'high', { summary: '😀'.repeat(300) })]);
    const label = discussProps(screen.getByTestId('wisp-concern-row'))!.label as string;
    expect(label).toBe(`${'😀'.repeat(240)}…`);
  });

  it.each([
    ['the chat is not in Wisp mode', null],
    ['the chat is on another grant', { grantId: 'g2', status: 'active' }],
    ['the grant is paused (no composer to bring it into)', { grantId: 'g1', status: 'paused' }],
  ])('no Discuss while %s', async (_why, wisp) => {
    chat.wisp = wisp;
    await mountWith([concern('a', 'high', { subject: { kind: 'device', id: 'dev-1' } })]);
    expect(discussProps(screen.getByTestId('wisp-concern-row'))).toBeNull();
  });

  it.each(['incident', 'integration', 'readiness'])('a %s concern has nothing to link, so no Discuss', async (kind) => {
    await mountWith([concern('a', 'high', { subject: { kind, id: 'x-1' } })]);
    expect(discussProps(screen.getByTestId('wisp-concern-row'))).toBeNull();
  });

  it.each(['resolved', 'dismissed'])('a %s concern offers no Discuss', async (status) => {
    api.listWispConcerns.mockResolvedValue([concern('a', 'high', { status })]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" />);
    fireEvent.click(await screen.findByTestId('wisp-concerns-filter'));
    expect(discussProps(await screen.findByTestId('wisp-concern-row'))).toBeNull();
  });
});

describe('WispConcernsPanel', () => {
  it('fetches live concerns and groups rows high to info', async () => {
    await mountWith([concern('a', 'low'), concern('b', 'high'), concern('c', 'info'), concern('d', 'medium')]);
    expect(api.listWispConcerns).toHaveBeenCalledWith('g1', ['open', 'snoozed']);
    const ids = screen.getAllByTestId('wisp-concern-row').map((r) => r.getAttribute('data-concern-id'));
    expect(ids).toEqual(['b', 'd', 'a', 'c']);
  });

  it('shows nudge state', async () => {
    await mountWith([
      concern('a', 'high', { recipient: { snoozedUntil: new Date(Date.now() + 3600_000).toISOString(), digestOnly: false } }),
      concern('b', 'low', { recipient: { snoozedUntil: null, digestOnly: true } }),
    ]);
    const [a, b] = screen.getAllByTestId('wisp-concern-row');
    expect(a!.textContent).toContain('quiet until');
    expect(b!.textContent).toContain('digest only');
  });

  it('hides the "quiet until" line once the concern is resolved or dismissed', async () => {
    const recipient = { snoozedUntil: new Date(Date.now() + 3600_000).toISOString(), digestOnly: false };
    await mountWith([
      concern('r', 'high', { status: 'resolved', recipient }),
      concern('d', 'medium', { status: 'dismissed', recipient }),
      concern('s', 'low', { status: 'snoozed', recipient }),
    ]);
    const rows = Object.fromEntries(screen.getAllByTestId('wisp-concern-row').map((r) => [r.getAttribute('data-concern-id'), r]));
    expect(rows.r!.textContent).not.toContain('quiet until');
    expect(rows.d!.textContent).not.toContain('quiet until');
    expect(rows.s!.textContent).toContain('quiet until');
  });

  it('#concern=<id> expands that row', async () => {
    window.location.hash = '#concern=b';
    await mountWith([concern('a', 'high'), concern('b', 'low')]);
    await waitFor(() => expect(screen.getByTestId('wisp-concern-select-b').getAttribute('aria-expanded')).toBe('true'));
    expect(screen.getByTestId('wisp-concern-select-a').getAttribute('aria-expanded')).toBe('false');
    act(() => { window.location.hash = '#concern=a'; });
    await waitFor(() => expect(screen.getByTestId('wisp-concern-select-a').getAttribute('aria-expanded')).toBe('true'));
  });

  it('crossOrg lists the whole grant (no switcher narrowing); the sidebar default stays ambient', async () => {
    render(<WispConcernsPanel grantId="g1" threadId="t1" crossOrg />);
    await waitFor(() => expect(api.listWispConcerns).toHaveBeenCalledWith('g1', ['open', 'snoozed'], { crossOrg: true }));
  });

  it('a deep link to a concern that was resolved meanwhile widens to all statuses and shows it (W06 review focus 3)', async () => {
    window.location.hash = '#concern=gone';
    api.listWispConcerns.mockImplementation(async (_g: string, statuses: string[]) =>
      statuses.includes('resolved') ? [concern('a', 'high'), concern('gone', 'low', { status: 'resolved' })] : [concern('a', 'high')]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" />);
    await waitFor(() => expect(screen.getByTestId('wisp-concern-select-gone').getAttribute('aria-expanded')).toBe('true'));
    expect(api.listWispConcerns).toHaveBeenLastCalledWith('g1', ['open', 'snoozed', 'resolved', 'dismissed']);
  });

  it('a deep link to an id that is in no list widens once and does not loop', async () => {
    window.location.hash = '#concern=nope';
    await mountWith([concern('a', 'high')]);
    await waitFor(() => expect(api.listWispConcerns).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(api.listWispConcerns).toHaveBeenCalledTimes(2);
  });

  it('a malformed #concern= hash is ignored, not a crash', async () => {
    window.location.hash = '#concern=%E0%A4%A';
    await mountWith([concern('a', 'high')]);
    expect(screen.getByTestId('wisp-concern-select-a').getAttribute('aria-expanded')).toBe('false');
  });

  it('selecting a row expands it without touching the host page hash', async () => {
    window.location.hash = '#tab=software';
    await mountWith([concern('a', 'high')]);
    fireEvent.click(screen.getByTestId('wisp-concern-select-a'));
    expect(screen.getByTestId('wisp-concern-select-a').getAttribute('aria-expanded')).toBe('true');
    expect(window.location.hash).toBe('#tab=software');
    fireEvent.click(screen.getByTestId('wisp-concern-select-a'));
    expect(screen.getByTestId('wisp-concern-select-a').getAttribute('aria-expanded')).toBe('false');
    expect(window.location.hash).toBe('#tab=software');
  });

  it('snooze 1 hour calls the api with now+1h and refetches', async () => {
    await mountWith([concern('a', 'high')]);
    fireEvent.click(screen.getByTestId('wisp-concern-snooze-a'));
    const before = Date.now();
    fireEvent.click(screen.getByTestId('wisp-concern-snooze-1h-a'));
    await waitFor(() => expect(api.snoozeWispConcern).toHaveBeenCalledTimes(1));
    const [id, grant, until] = api.snoozeWispConcern.mock.calls[0]!;
    expect([id, grant]).toEqual(['a', 'g1']);
    expect(Math.abs((until as Date).getTime() - (before + 3600_000))).toBeLessThan(5000);
    await waitFor(() => expect(api.listWispConcerns).toHaveBeenCalledTimes(2));
  });

  it('resolve submit sends the typed outcome and is disabled when empty', async () => {
    await mountWith([concern('a', 'high')]);
    fireEvent.click(screen.getByTestId('wisp-concern-resolve-a'));
    const submit = screen.getByTestId('wisp-concern-resolve-submit-a') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('wisp-concern-outcome-a'), { target: { value: 'rebooted it' } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(api.resolveWispConcern).toHaveBeenCalledWith('a', 'g1', 'rebooted it'));
    await waitFor(() => expect(api.listWispConcerns).toHaveBeenCalledTimes(2));
  });

  it('a 401 ActionError from dismiss adds no toast', async () => {
    api.dismissWispConcern.mockRejectedValue(new ActionError('expired', 401));
    await mountWith([concern('a', 'high')]);
    fireEvent.click(screen.getByTestId('wisp-concern-dismiss-a'));
    await waitFor(() => expect(api.dismissWispConcern).toHaveBeenCalledWith('a', 'g1'));
    await act(async () => { await Promise.resolve(); });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a non-ActionError produces one error toast; an ActionError produces none', async () => {
    api.dismissWispConcern.mockRejectedValueOnce(new Error('boom'));
    await mountWith([concern('a', 'high')]);
    fireEvent.click(screen.getByTestId('wisp-concern-dismiss-a'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(showToast.mock.calls[0]![0].type).toBe('error');
    api.dismissWispConcern.mockRejectedValueOnce(new ActionError('bad', 400));
    fireEvent.click(screen.getByTestId('wisp-concern-dismiss-a'));
    await waitFor(() => expect(api.dismissWispConcern).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('filter toggle requests all statuses', async () => {
    await mountWith([concern('a', 'high')]);
    fireEvent.click(screen.getByTestId('wisp-concerns-filter'));
    await waitFor(() =>
      expect(api.listWispConcerns).toHaveBeenLastCalledWith('g1', ['open', 'snoozed', 'resolved', 'dismissed']));
  });

  it('#10104: a refreshKey change reloads, clearing a failed load (paused grant resumed)', async () => {
    api.listWispConcerns.mockRejectedValueOnce(new Error('409 grant_inactive'));
    const { rerender } = render(<WispConcernsPanel grantId="g1" threadId="t1" refreshKey={0} />);
    await screen.findByTestId('wisp-concerns-load-error');
    api.listWispConcerns.mockResolvedValue([concern('a', 'high')]);
    rerender(<WispConcernsPanel grantId="g1" threadId="t1" refreshKey={1} />);
    await screen.findAllByTestId('wisp-concern-row');
    expect(screen.queryByTestId('wisp-concerns-load-error')).toBeNull();
    expect(api.listWispConcerns).toHaveBeenCalledTimes(2);
  });

  it('renders the empty state', async () => {
    render(<WispConcernsPanel grantId="g1" threadId="t1" />);
    expect(await screen.findByTestId('wisp-concerns-empty')).toBeTruthy();
    expect(screen.queryAllByTestId('wisp-concern-row')).toHaveLength(0);
  });

  it('#10143: a system readiness concern with a same-origin href renders an open link; unsafe hrefs and model-raised concerns do not', async () => {
    await mountWith([
      concern('a', 'low', { signature: 'wisp-readiness:no-effective-agent:o1', evidence: { href: '/settings/ai-agents' } }),
      concern('b', 'low', { signature: 'wisp-readiness:x', evidence: { href: 'https://evil.example/x' } }),
      concern('c', 'low', { signature: 'wisp-readiness:x', evidence: { href: '//evil.example' } }),
      concern('d', 'low', { signature: 'wisp-readiness:x', evidence: { href: 'javascript:alert(1)' } }),
      concern('e', 'low', { signature: 'wisp-readiness:x', evidence: { href: 5 } }),
      concern('f', 'low'),
      // Model-authored evidence (raise_concern) never links, even to a same-origin path.
      concern('g', 'low', { evidence: { href: '/settings/ai-agents' } }),
    ]);
    expect(screen.getByTestId('wisp-concern-link-a').getAttribute('href')).toBe('/settings/ai-agents');
    for (const id of ['b', 'c', 'd', 'e', 'f', 'g']) expect(screen.queryByTestId(`wisp-concern-link-${id}`)).toBeNull();
  });

  it('W06 T7: a concern whose proposal waits on a person links to its approval card', async () => {
    await mountWith([concern('a', 'high', { approvalIntentId: INT1, proposal: proposal({ state: 'awaiting_approval' }) }), concern('b', 'low')]);
    expect(screen.getByTestId('wisp-concern-approval-a').getAttribute('href')).toBe(`/approvals#intent-${INT1}`);
    expect(screen.queryByTestId('wisp-concern-approval-b')).toBeNull();
  });

  it('#12476: clicking the approval link while on /approvals fires hashchange', async () => {
    window.history.pushState({}, '', '/approvals#intent-other');
    const standIn = installAstroClientRouterStandIn();
    const onHashChange = vi.fn();
    window.addEventListener('hashchange', onHashChange);
    try {
      await mountWith([concern('a', 'high', { approvalIntentId: INT1, proposal: proposal({ state: 'awaiting_approval' }) })]);
      fireEvent.click(screen.getByTestId('wisp-concern-approval-a'));
      expect(window.location.hash).toBe(`#intent-${INT1}`);
      await waitFor(() => expect(onHashChange).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener('hashchange', onHashChange);
      standIn.uninstall();
      window.history.pushState({}, '', '/');
    }
  });

  describe('W06 T16 nudge feedback (w00 A34)', () => {
    const nudged = (feedback: string | null = null) => ({ nudgeCount: 1, snoozedUntil: null, digestOnly: false, feedback });

    it('offers Useful / Not useful only on a concern that was nudged', async () => {
      await mountWith([concern('a', 'high', { recipient: nudged() }), concern('b', 'low', { recipient: { ...nudged(), nudgeCount: 0 } }), concern('c', 'low')]);
      expect(screen.getByTestId('wisp-concern-useful-a')).toBeTruthy();
      expect(screen.queryByTestId('wisp-concern-useful-b')).toBeNull();
      expect(screen.queryByTestId('wisp-concern-useful-c')).toBeNull();
    });

    it('a recorded choice stays visible after the server resets nudgeCount to 0 (QA sweep 2026-10-24)', async () => {
      // recordFeedback zeroes nudge_count; the row must still show the answer, not drop to nothing.
      await mountWith([concern('a', 'high', { recipient: { ...nudged('useful'), nudgeCount: 0 } })]);
      expect(screen.getByTestId('wisp-concern-feedback-given-a')).toBeTruthy();
      expect(screen.queryByTestId('wisp-concern-useful-a')).toBeNull();
    });

    it('Useful posts at once and the row shows the choice from the server recipient', async () => {
      api.feedbackWispConcern.mockResolvedValue(nudged('useful'));
      await mountWith([concern('a', 'high', { recipient: nudged() })]);
      api.listWispConcerns.mockImplementation(() => new Promise(() => {})); // the refetch never lands: only the server answer can update the row
      fireEvent.click(screen.getByTestId('wisp-concern-useful-a'));
      await waitFor(() => expect(api.feedbackWispConcern).toHaveBeenCalledWith('a', 'g1', true));
      expect(await screen.findByTestId('wisp-concern-feedback-given-a')).toBeTruthy();
      expect(screen.queryByTestId('wisp-concern-useful-a')).toBeNull();
    });

    it('Not useful opens an optional note and sends it once', async () => {
      api.feedbackWispConcern.mockResolvedValue(nudged('not_useful'));
      await mountWith([concern('a', 'high', { recipient: nudged() })]);
      fireEvent.click(screen.getByTestId('wisp-concern-not-useful-a'));
      expect(api.feedbackWispConcern).not.toHaveBeenCalled();
      const note = screen.getByTestId('wisp-concern-feedback-note-a') as HTMLInputElement;
      expect(note.maxLength).toBe(200);
      fireEvent.change(note, { target: { value: 'not my customer' } });
      fireEvent.click(screen.getByTestId('wisp-concern-feedback-send-a'));
      await waitFor(() => expect(api.feedbackWispConcern).toHaveBeenCalledWith('a', 'g1', false, 'not my customer'));
      expect(api.feedbackWispConcern).toHaveBeenCalledTimes(1);
    });

    it('a 409 (answered elsewhere) closes the note editor and refetches so the recorded choice shows', async () => {
      api.feedbackWispConcern.mockRejectedValue(new ActionError('already recorded', 409));
      await mountWith([concern('a', 'high', { recipient: nudged() })]);
      api.listWispConcerns.mockResolvedValue([concern('a', 'high', { recipient: nudged('useful') })]);
      fireEvent.click(screen.getByTestId('wisp-concern-not-useful-a'));
      fireEvent.click(screen.getByTestId('wisp-concern-feedback-send-a'));
      expect(await screen.findByTestId('wisp-concern-feedback-given-a')).toBeTruthy();
      expect(screen.queryByTestId('wisp-concern-feedback-note-a')).toBeNull();
      expect(showToast).not.toHaveBeenCalled(); // runAction already toasted the server's message
    });

    it('any other failure keeps the buttons enabled and shows no choice', async () => {
      api.feedbackWispConcern.mockRejectedValue(new ActionError('nope', 500));
      await mountWith([concern('a', 'high', { recipient: nudged() })]);
      fireEvent.click(screen.getByTestId('wisp-concern-useful-a'));
      await waitFor(() => expect((screen.getByTestId('wisp-concern-useful-a') as HTMLButtonElement).disabled).toBe(false));
      expect(screen.queryByTestId('wisp-concern-feedback-given-a')).toBeNull();
    });

    it('a recorded choice shows instead of the buttons', async () => {
      await mountWith([concern('a', 'high', { recipient: nudged('not_useful') })]);
      expect(screen.getByTestId('wisp-concern-feedback-given-a')).toBeTruthy();
      expect(screen.queryByTestId('wisp-concern-not-useful-a')).toBeNull();
    });
  });

  it('renders the load failure', async () => {
    api.listWispConcerns.mockRejectedValue(new Error('x'));
    render(<WispConcernsPanel grantId="g1" threadId="t1" />);
    expect((await screen.findByTestId('wisp-concerns-load-error')).textContent).toContain("Couldn't load concerns");
  });
});

describe('WispConcernsPanel: what became of the proposal (#12956)', () => {
  const card = () => screen.getByTestId('wisp-concern-proposal-a');

  it.each(CONCERN_PROPOSAL_STATES)('renders the %s state, with "review approval" only while it waits on a person', async (state) => {
    const pending = state === 'awaiting_approval';
    await mountWith([concern('a', 'high', {
      proposal: proposal({ state, refusal: state === 'refused' ? 'target_not_in_org' : null }),
      approvalIntentId: pending ? INT1 : null,
    })]);
    expect(card()).toHaveAttribute('data-state', state);
    expect(card()).toHaveTextContent('KIOSK-01');
    // Every state has its own words: a missing label would show the raw key.
    expect(card().textContent).not.toMatch(/wispConcerns\./);
    expect(screen.queryByTestId('wisp-concern-approval-a') !== null).toBe(pending);
  });

  it('every state reads differently', async () => {
    const texts = new Set<string>();
    for (const state of CONCERN_PROPOSAL_STATES) {
      await mountWith([concern('a', 'high', { proposal: proposal({ state, refusal: state === 'refused' ? 'create_refused' : null }) })]);
      texts.add(card().getAttribute('data-state') + ':' + (screen.getByTestId('wisp-concern-proposal-text-a').textContent ?? ''));
      cleanup();
    }
    expect(new Set([...texts].map((t) => t.split(':').slice(1).join(':'))).size).toBe(CONCERN_PROPOSAL_STATES.length);
  });

  it.each(WISP_PROPOSAL_REFUSAL_CODES)('a refusal %s shows its own reason, never a raw key', async (code) => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'refused', refusal: code }) })]);
    const reason = screen.getByTestId('wisp-concern-proposal-reason-a');
    expect(reason.textContent ?? '').not.toMatch(/wispConcerns\./);
    expect((reason.textContent ?? '').trim()).not.toBe('');
    expect(reason.textContent).not.toContain(code);
  });

  it('every refusal code reads differently', async () => {
    const reasons = new Set<string>();
    for (const code of WISP_PROPOSAL_REFUSAL_CODES) {
      await mountWith([concern('a', 'high', { proposal: proposal({ state: 'refused', refusal: code }) })]);
      reasons.add(screen.getByTestId('wisp-concern-proposal-reason-a').textContent ?? '');
      cleanup();
    }
    expect(reasons.size).toBe(WISP_PROPOSAL_REFUSAL_CODES.length);
  });

  it('shows the refusal reason from its code', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'refused', refusal: 'target_not_in_org' }) })]);
    expect(screen.getByTestId('wisp-concern-proposal-reason-a')).toHaveTextContent(/organization/i);
  });

  it('a refusal code this build does not know shows the catch-all reason, never the server text', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'refused', refusal: 'quantum_veto' }) })]);
    const reason = screen.getByTestId('wisp-concern-proposal-reason-a');
    expect(reason).toHaveTextContent('Breeze would not create the approval card.');
    expect(reason.textContent).not.toContain('quantum_veto');
  });

  it('only a refused proposal shows a reason', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'would_do' }) })]);
    expect(screen.queryByTestId('wisp-concern-proposal-reason-a')).toBeNull();
  });

  it('a decided proposal never offers "review approval", even if an approval id is still on the wire', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'declined' }), approvalIntentId: INT1 })]);
    expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
  });

  it('a pending proposal without an approval id offers no link (the server withholds it: another org, a partner concern)', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'awaiting_approval' }), approvalIntentId: null })]);
    expect(card()).toHaveAttribute('data-state', 'awaiting_approval');
    expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
  });

  it('an approval id with no proposal offers no link', async () => {
    await mountWith([concern('a', 'high', { approvalIntentId: INT1 })]);
    expect(screen.queryByTestId('wisp-concern-approval-a')).toBeNull();
  });

  it('treats a malformed proposal as none', async () => {
    await mountWith([concern('a', 'high', { proposal: { state: 'teleported' } })]);
    expect(screen.queryByTestId('wisp-concern-proposal-a')).toBeNull();
  });

  // #12978: the card describes the proposal in a person's words.
  const SIGNATURE = 'manage_services(deviceId=6eae0f70-0000-4000-8000-000000000000, action=restart, serviceName=Spooler)';

  it.each(CONCERN_PROPOSAL_STATES)('the %s card shows the action label, never the audit signature', async (state) => {
    await mountWith([concern('a', 'high', {
      proposal: proposal({
        state, refusal: state === 'refused' ? 'unknown_arguments' : null,
        targetSummary: SIGNATURE, actionLabel: 'Restart service "Spooler" on KIOSK-01',
      }),
    })]);
    expect(screen.getByTestId('wisp-concern-proposal-text-a')).toHaveTextContent('Restart service "Spooler" on KIOSK-01');
    expect(card().textContent).not.toContain('manage_services(');
  });

  it('an older API that sends no action label still renders the card, from the target summary', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'would_do', targetSummary: SIGNATURE }) })]);
    expect(screen.getByTestId('wisp-concern-proposal-text-a')).toHaveTextContent(SIGNATURE);
  });

  it('a refused card says what Wisp wanted, then why it was not sent; never "Target not resolved"', async () => {
    await mountWith([concern('a', 'high', {
      proposal: proposal({
        state: 'refused', refusal: 'unknown_arguments',
        targetSummary: 'Target not resolved', actionLabel: 'Manage services: restart',
      }),
    })]);
    const text = screen.getByTestId('wisp-concern-proposal-text-a');
    const reason = screen.getByTestId('wisp-concern-proposal-reason-a');
    expect(text).toHaveTextContent('Wisp wanted to do this: Manage services: restart');
    // The sentence before the target never says "not sent", so the target
    // cannot read as the reason.
    expect(text.textContent).not.toMatch(/not sent/i);
    expect(reason).toHaveTextContent('Not sent: The proposal had settings this action does not take.');
    // What Wisp wanted comes first, then why.
    expect(text.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card().textContent).not.toContain('Target not resolved');
  });

  it('server text in the action label renders as text, never as markup', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'would_do', actionLabel: '<img src=x onerror="alert(1)">' }) })]);
    expect(card().querySelector('img')).toBeNull();
    expect(card()).toHaveTextContent('<img src=x onerror="alert(1)">');
  });

  it('server text in the target renders as text, never as markup', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'would_do', targetSummary: '<img src=x onerror="alert(1)">' }) })]);
    expect(card().querySelector('img')).toBeNull();
    expect(card()).toHaveTextContent('<img src=x onerror="alert(1)">');
  });
});

describe('WispConcernsPanel: whether the fix held, and why an approved fix was not run (#12956 W02)', () => {
  const LABEL = 'Restart service "Spooler" on KIOSK-01';
  const SIGNATURE = 'manage_services(deviceId=6eae0f70-0000-4000-8000-000000000000, action=restart, serviceName=Spooler)';
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const text = () => screen.getByTestId('wisp-concern-proposal-text-a').textContent ?? '';
  /** No key, no op key, no uuid, no `snake_case` code: text for a person. */
  const expectPersonText = (s: string) => {
    expect(s).not.toMatch(/wispConcerns\./);
    expect(s).not.toMatch(/manage_services|restart\b:/);
    expect(s).not.toMatch(UUID);
    expect(s).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  };

  it.each(PROPOSAL_VERIFICATION_STATES)('a done card with verification %s says so in words, with the action label', async (verification) => {
    await mountWith([concern('a', 'high', {
      proposal: proposal({ state: 'done', verification, targetSummary: SIGNATURE, actionLabel: LABEL }),
    })]);
    const line = screen.getByTestId('wisp-concern-verification-a');
    expect(line).toHaveAttribute('data-verification', verification);
    expect(text()).toContain(LABEL);
    expect(text()).not.toContain(SIGNATURE);
    expectPersonText(text());
  });

  it('every verification state reads differently', async () => {
    const seen = new Set<string>();
    for (const verification of PROPOSAL_VERIFICATION_STATES) {
      await mountWith([concern('a', 'high', { proposal: proposal({ state: 'done', verification, actionLabel: LABEL }) })]);
      seen.add(text());
      cleanup();
    }
    expect(seen.size).toBe(PROPOSAL_VERIFICATION_STATES.length);
  });

  it('held, did not hold and could not tell are each stated plainly', async () => {
    const said = async (verification: string) => {
      await mountWith([concern('a', 'high', { proposal: proposal({ state: 'done', verification, actionLabel: LABEL }) })]);
      const s = text();
      cleanup();
      return s;
    };
    expect(await said('held')).toMatch(/It held\./);
    expect(await said('did_not_hold')).toMatch(/did not hold/);
    expect(await said('unknown')).toMatch(/could not tell/);
  });

  it('a done card from an older API (no verification) shows no verification line', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'done', actionLabel: LABEL }) })]);
    expect(screen.queryByTestId('wisp-concern-verification-a')).toBeNull();
    expect(text()).toContain(LABEL);
  });

  it.each(CONCERN_PROPOSAL_STATES.filter((s) => s !== 'done'))('a %s card never shows a verification line, whatever the wire says', async (state) => {
    await mountWith([concern('a', 'high', {
      proposal: proposal({ state, verification: 'held', refusal: state === 'refused' ? 'create_refused' : null, actionLabel: LABEL }),
    })]);
    expect(screen.queryByTestId('wisp-concern-verification-a')).toBeNull();
    expect(text()).not.toMatch(/held/i);
  });

  it('service running: the card says the approved restart was not run because the service was running', async () => {
    await mountWith([concern('a', 'high', {
      proposal: proposal({ state: 'not_run', notRun: 'service_running', targetSummary: SIGNATURE, actionLabel: LABEL }),
    })]);
    expect(screen.getByTestId('wisp-concern-proposal-a')).toHaveAttribute('data-not-run', 'service_running');
    expect(text()).toBe(`Not run: ${LABEL}. The service was running when it was approved.`);
    expectPersonText(text());
  });

  it('unconfirmed: the card says monitoring could not confirm the service was down', async () => {
    await mountWith([concern('a', 'high', {
      proposal: proposal({ state: 'not_run', notRun: 'unconfirmed', targetSummary: SIGNATURE, actionLabel: LABEL }),
    })]);
    expect(screen.getByTestId('wisp-concern-proposal-a')).toHaveAttribute('data-not-run', 'unconfirmed');
    expect(text()).toBe(`Not run: ${LABEL}. Monitoring could not confirm the service was down at release.`);
    expectPersonText(text());
  });

  it('a not-run card whose reason this build does not know still says it was not run, and nothing was sent', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'not_run', notRun: 'cosmic_rays', actionLabel: LABEL }) })]);
    expect(text()).toMatch(/^Not run: /);
    expect(text()).toMatch(/nothing was sent/i);
    expect(text()).not.toContain('cosmic_rays');
    expectPersonText(text());
  });

  it('the not-run reasons and the fallback each read differently', async () => {
    const seen = new Set<string>();
    for (const notRun of ['service_running', 'unconfirmed', null]) {
      await mountWith([concern('a', 'high', { proposal: proposal({ state: 'not_run', notRun, actionLabel: LABEL }) })]);
      seen.add(text());
      cleanup();
    }
    expect(seen.size).toBe(3);
  });

  it('a not-run card never claims the fix ran or held', async () => {
    await mountWith([concern('a', 'high', { proposal: proposal({ state: 'not_run', notRun: 'unconfirmed', verification: 'held', actionLabel: LABEL }) })]);
    expect(screen.queryByTestId('wisp-concern-verification-a')).toBeNull();
    expect(text()).not.toMatch(/Wisp did|held/i);
  });
});

describe('WispConcernsPanel: a digest review lists the concerns behind it first (#12956)', () => {
  it('lists the reviewed concerns first, in the digest order, under their own heading, each with its proposal state', async () => {
    api.listWispConcerns.mockResolvedValue([
      concern('a', 'high'),
      concern('b', 'low', { proposal: proposal({ state: 'would_do' }) }),
      concern('x', 'high'),
    ]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" reviewConcernIds={['b', 'a']} />);
    const rows = await screen.findAllByTestId('wisp-concern-row');
    expect(rows.map((r) => r.getAttribute('data-concern-id'))).toEqual(['b', 'a', 'x']);
    const review = screen.getByTestId('wisp-concerns-review');
    expect(within(review).getByTestId('wisp-concerns-review-heading')).toHaveTextContent('From this digest');
    expect(within(review).getAllByTestId('wisp-concern-row').map((r) => r.getAttribute('data-concern-id'))).toEqual(['b', 'a']);
    expect(within(review).getByTestId('wisp-concern-proposal-b')).toHaveAttribute('data-state', 'would_do');
    expect(screen.getByTestId('wisp-concerns-review-see-all')).toHaveAttribute('href', '#needs-you');
  });

  it('ids the server did not return are ignored: the review only filters what the grant can already see', async () => {
    api.listWispConcerns.mockResolvedValue([concern('a', 'high')]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" reviewConcernIds={['a', 'zz']} />);
    const review = await screen.findByTestId('wisp-concerns-review');
    expect(within(review).getAllByTestId('wisp-concern-row').map((r) => r.getAttribute('data-concern-id'))).toEqual(['a']);
  });

  it('a reviewed concern resolved since the digest widens the list once so it still shows', async () => {
    api.listWispConcerns.mockImplementation(async (_g: string, statuses: string[]) =>
      statuses.includes('resolved') ? [concern('a', 'high'), concern('gone', 'low', { status: 'resolved' })] : [concern('a', 'high')]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" reviewConcernIds={['gone']} />);
    await waitFor(() => expect(within(screen.getByTestId('wisp-concerns-review')).getAllByTestId('wisp-concern-row')
      .map((r) => r.getAttribute('data-concern-id'))).toEqual(['gone']));
    expect(api.listWispConcerns).toHaveBeenLastCalledWith('g1', ['open', 'snoozed', 'resolved', 'dismissed']);
  });

  it('a review naming ids in no list widens once and does not loop', async () => {
    api.listWispConcerns.mockResolvedValue([concern('a', 'high')]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" reviewConcernIds={['nope']} />);
    await waitFor(() => expect(api.listWispConcerns).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });
    expect(api.listWispConcerns).toHaveBeenCalledTimes(2);
  });

  it('without a review, or when none of its concerns is listed, there is no review section', async () => {
    await mountWith([concern('a', 'high')]);
    expect(screen.queryByTestId('wisp-concerns-review')).toBeNull();
    cleanup();
    api.listWispConcerns.mockResolvedValue([concern('a', 'high')]);
    render(<WispConcernsPanel grantId="g1" threadId="t1" reviewConcernIds={[]} />);
    await screen.findAllByTestId('wisp-concern-row');
    expect(screen.queryByTestId('wisp-concerns-review')).toBeNull();
  });

  it('"See everything" leaves the review on this page with a real hashchange', async () => {
    window.history.pushState({}, '', '/ai/wisp/thread/t1#review=a');
    const standIn = installAstroClientRouterStandIn();
    const onHashChange = vi.fn();
    window.addEventListener('hashchange', onHashChange);
    try {
      api.listWispConcerns.mockResolvedValue([concern('a', 'high')]);
      render(<WispConcernsPanel grantId="g1" threadId="t1" reviewConcernIds={['a']} />);
      fireEvent.click(await screen.findByTestId('wisp-concerns-review-see-all'));
      expect(window.location.hash).toBe('#needs-you');
      await waitFor(() => expect(onHashChange).toHaveBeenCalled());
    } finally {
      window.removeEventListener('hashchange', onHashChange);
      standIn.uninstall();
      window.history.pushState({}, '', '/');
    }
  });
});

describe('WispConcernsPanel: rolled-up concerns and the count (#12946)', () => {
  const kid = (id: string) => concern(id, 'low', { subject: { kind: 'device', id: 'dev-' + id } });
  const parent = (extra: Record<string, unknown> = {}) => concern('P', 'low', {
    subject: { kind: 'incident', id: 'inc-1' }, summary: '3 devices: defender signatures stale',
    evidence: { rollup: 'device_pattern' }, childConcernIds: ['k1', 'k2', 'k3'], ...extra,
  });
  const topLevelIds = (group: HTMLElement) =>
    [...group.querySelectorAll(':scope > ul > [data-testid="wisp-concern-row"]')].map((r) => r.getAttribute('data-concern-id'));

  it("a rollup parent's children are listed under it, not beside it", async () => {
    await mountWith([parent(), kid('k1'), kid('k2'), kid('k3'), concern('solo', 'low')]);
    expect(topLevelIds(screen.getByTestId('wisp-concerns-group-low'))).toEqual(['P', 'solo']);
    const children = screen.getByTestId('wisp-concern-children-P');
    expect(within(children).getAllByTestId('wisp-concern-row').map((r) => r.getAttribute('data-concern-id'))).toEqual(['k1', 'k2', 'k3']);
    // Every row is still on the page, once.
    expect(screen.getAllByTestId('wisp-concern-row')).toHaveLength(5);
  });

  it('a snoozed parent folds nothing, as in the brief: its children stand on their own', async () => {
    await mountWith([parent({ status: 'snoozed' }), kid('k1'), kid('k2'), kid('k3')]);
    expect(topLevelIds(screen.getByTestId('wisp-concerns-group-low'))).toEqual(['P', 'k1', 'k2', 'k3']);
    expect(screen.queryByTestId('wisp-concern-children-P')).toBeNull();
  });

  it("hands the host each load's concerns with the server's count", async () => {
    const count = { total: 250, bySeverity: { high: 0, medium: 0, low: 250, info: 0 } };
    wire.needsYouCount = count;
    api.listWispConcerns.mockResolvedValue([concern('a', 'low')]);
    const onLoaded = vi.fn();
    render(<WispConcernsPanel grantId="g1" threadId="t1" onLoaded={onLoaded} />);
    await waitFor(() => expect(onLoaded).toHaveBeenCalledWith([expect.objectContaining({ id: 'a' })], count));
  });
});

describe('WispConcernsPanel: whose concern it is, and the way to its record', () => {
  const allGrants = [...viewer.grants];
  beforeEach(() => { viewer.grants = [...allGrants]; });
  const rowOf = (id: string) => within(screen.getAllByTestId('wisp-concern-row').find((r) => r.dataset.concernId === id)!);

  it('each concern names its organization, as a link to that organization', async () => {
    await mountWith([concern('a', 'high'), concern('b', 'high', { orgId: 'o-2' })]);
    expect(rowOf('a').getByRole('link', { name: 'Greenwood Dental' })).toHaveAttribute('href', '/organizations/o');
    expect(rowOf('b').getByRole('link', { name: 'Birch Legal' })).toHaveAttribute('href', '/organizations/o-2');
  });

  it('a concern across customers says so; one whose name is not known never guesses', async () => {
    await mountWith([concern('a', 'high', { orgId: null, subject: { kind: 'incident', id: 'a' } }), concern('b', 'high', { orgId: 'gone' })]);
    expect(rowOf('a').getByTestId('wisp-concern-org')).toHaveTextContent('Several organizations');
    expect(rowOf('b').getByTestId('wisp-concern-org')).toHaveTextContent('Another organization');
    expect(rowOf('b').queryByTestId('org-record-link')).toBeNull();
  });

  it('says nothing about the organization while the list of names is not there', async () => {
    orgList.loaded = false;
    try {
      await mountWith([concern('a', 'high'), concern('b', 'high', { orgId: null, subject: { kind: 'incident', id: 'b' } })]);
      expect(rowOf('a').queryByTestId('wisp-concern-org')).toBeNull();
      expect(rowOf('b').getByTestId('wisp-concern-org')).toHaveTextContent('Several organizations');
    } finally { orgList.loaded = true; }
  });

  it('a concern closed because its record is gone offers no link to that record', async () => {
    await mountWith([concern('a', 'high', { status: 'resolved', outcome: 'subject_gone' }), concern('b', 'high', { status: 'resolved', outcome: 'Replaced the disk' })]);
    expect(rowOf('a').queryByTestId('wisp-concern-open-a')).toBeNull();
    expect(rowOf('b').getByTestId('wisp-concern-open-b')).toBeTruthy();
  });

  it('without the right to read organizations the name is plain text', async () => {
    viewer.grants = [];
    await mountWith([concern('a', 'high')]);
    expect(rowOf('a').getByTestId('wisp-concern-org')).toHaveTextContent('Greenwood Dental');
    expect(rowOf('a').queryByRole('link')).toBeNull();
  });

  it.each([
    ['device', 'Open device', '/devices/x-1'],
    ['ticket', 'Open ticket', '/tickets/x-1'],
    ['alert', 'Open alert', '/alerts/x-1'],
    ['site', 'Open site', '/sites/x-1'],
    ['quote', 'Open quote', '/billing/quotes/x-1'],
    ['invoice', 'Open invoice', '/billing/invoices/x-1'],
    ['contract', 'Open contract', '/contracts/x-1'],
  ])('a %s concern links to that record', async (kind, name, href) => {
    await mountWith([concern('a', 'high', { subject: { kind, id: 'x-1' } })]);
    expect(rowOf('a').getByRole('link', { name })).toHaveAttribute('href', href);
  });

  it('offers no record the person may not read, and none for a subject without a page', async () => {
    viewer.grants = ['tickets'];
    await mountWith([
      concern('a', 'high', { subject: { kind: 'device', id: 'd-1' } }),
      concern('b', 'high'),
      concern('c', 'high', { subject: { kind: 'incident', id: 'c' } }),
    ]);
    expect(rowOf('a').queryByTestId('wisp-concern-open-a')).toBeNull();
    expect(rowOf('b').getByTestId('wisp-concern-open-b')).toBeTruthy();
    expect(rowOf('c').queryByTestId('wisp-concern-open-c')).toBeNull();
  });
});

it('writes until when a concern is quiet in the language of the person', async () => {
  formatsIn('de-DE');
  await mountWith([concern('a', 'high', { recipient: { snoozedUntil: '2099-03-09T12:00:00Z', digestOnly: false } })]);
  expect(screen.getByTestId('wisp-concern-quiet')).toHaveTextContent(/9\.3\.2099, \d/);
});
