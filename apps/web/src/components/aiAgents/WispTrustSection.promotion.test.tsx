// #12956 W03a (plan Task 10, A20): the pilot row's promotion block in the
// Wisp trust section, read from the routes' real report bodies.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WISP_PROMOTION_BLOCKED_REASONS, WISP_PROMOTION_INVALID_BY } from '@breeze/shared';
import { formatDate } from '@/lib/dateTimeFormat';
// The routes' real bodies, written by
// apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts.
// Static imports, so the import graph sees them.
import noPromotionFixture from '@/lib/__fixtures__/wispTrust/report.json';
import promotedFixture from '@/lib/__fixtures__/wispTrust/report-promoted.json';
import invalidFixture from '@/lib/__fixtures__/wispTrust/report-promotion-invalid.json';
import pendingFixture from '@/lib/__fixtures__/wispTrust/report-promotion-pending.json';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const org = vi.hoisted(() => ({ currentOrgId: null as string | null }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel: (s: unknown) => unknown) => sel({ currentOrgId: org.currentOrgId }) }));
const showToast = vi.fn();
vi.mock('@/components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const viewer = vi.hoisted(() => ({ canWrite: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => resource === 'ai_agents' && action === 'write' && viewer.canWrite }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: null, partnerId: null } }),
}));
// The real runAction, watched: every promotion request and removal must go through it.
const run = vi.hoisted(() => ({ spy: null as null | ReturnType<typeof vi.fn> }));
vi.mock('@/lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/runAction')>();
  const spy = vi.fn(actual.runAction);
  run.spy = spy;
  return { ...actual, runAction: spy };
});

const { fetchWithAuth } = await import('../../stores/auth');
const { default: WispTrustSection } = await import('./WispTrustSection');
const fetchMock = vi.mocked(fetchWithAuth);

const ORG = '11111111-1111-4111-8111-111111111111';
const RESTART = 'manage_services:restart';
const PROMOTED_ID = promotedFixture.body.data.operations[0]!.promotion.current.id;
const INVALID_ID = invalidFixture.body.data.operations[0]!.promotion.current.id;

type Body = { data: Record<string, unknown> };
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** A real report body with the pilot row's promotion patched. */
const withPromotion = (fixture: { body: Body }, patch: Record<string, unknown>): Body => {
  const body = clone(fixture.body);
  const ops = body.data.operations as Array<Record<string, unknown>>;
  ops[0]!.promotion = { ...(ops[0]!.promotion as Record<string, unknown>), ...patch };
  return body;
};
/** The real no-promotion body as a server with proof collection on reads it: held back by the evidence. */
const blockedBody = (patch: Record<string, unknown> = {}) => withPromotion(noPromotionFixture, { requestRefusal: 'blocked', ...patch });
/** The real no-promotion body, eligible, with a second person to approve: a request can be made now. */
const requestableBody = () => withPromotion(noPromotionFixture, { creditedHeld: 21, blockedReason: null, pendingRequest: null, requestRefusal: null });
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;

let route: { report: () => Response; promote: () => Response; revoke: () => Response };
const reportGets = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/ai/agents/wisp-trust?'));
const postsTo = (path: string) =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url) === path && (init as RequestInit | undefined)?.method === 'POST')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as unknown);

beforeEach(() => {
  vi.clearAllMocks();
  org.currentOrgId = ORG;
  viewer.canWrite = true;
  route = {
    report: () => json(200, noPromotionFixture.body),
    promote: () => json(201, { intentId: '99999999-9999-4999-8999-999999999999' }),
    revoke: () => json(200, { revoked: true, promotionId: PROMOTED_ID }),
  };
  fetchMock.mockImplementation(async (url, init) => {
    const u = String(url);
    if ((init as RequestInit | undefined)?.method === 'POST') {
      if (u === '/ai/agents/graduation/promote') return route.promote();
      if (u === '/ai/agents/graduation/revoke') return route.revoke();
      throw new Error(`unexpected POST ${u}`);
    }
    if (u.startsWith('/wisp/grants')) return json(404, { error: 'not found' });
    if (u.startsWith('/ai/agents/wisp-trust/suspensions')) return json(200, { data: { items: [], next: null } });
    if (u.startsWith('/ai/agents/wisp-trust?')) return route.report();
    throw new Error(`unexpected ${u}`);
  });
});

const mountBlock = async () => {
  render(<WispTrustSection window={30} />);
  return screen.findByTestId('wisp-trust-promotion');
};

/** Text a person reads: never a key, the op key, a promotion id, any uuid or a `snake_case` code. */
const expectPersonText = (el: HTMLElement) => {
  const text = el.textContent ?? '';
  expect(text).not.toMatch(/aiAgentsPage\./);
  expect(text).not.toContain(RESTART);
  expect(text).not.toContain('manage_services');
  expect(text).not.toContain(PROMOTED_ID);
  expect(text).not.toContain(INVALID_ID);
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
};

describe('WispTrustSection: the promotion block (W03a)', () => {
  it('an organization with no promotion: proven restarts against the bar, why it cannot be requested yet, and no request', async () => {
    route.report = () => json(200, blockedBody());
    const block = await mountBlock();
    expect(screen.getByTestId('wisp-trust-promotion-progress')).toHaveTextContent('Proven restarts: 0 of 20.');
    expect(screen.getByTestId('wisp-trust-promotion-blocked')).toHaveTextContent('Not enough proven restarts yet to request a promotion.');
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expect(screen.queryByTestId('wisp-trust-promotion-current')).toBeNull();
    expect(screen.queryByTestId('wisp-trust-promotion-remove')).toBeNull();
    expect(screen.getByTestId('wisp-trust-promotion-second-person')).toHaveTextContent('A second person must approve a promotion');
    expectPersonText(block);
  });

  it('the block sits in the pilot row only', async () => {
    await mountBlock();
    expect(within(screen.getByTestId('wisp-trust-row-0')).getByTestId('wisp-trust-promotion')).toBeTruthy();
    expect(screen.getAllByTestId('wisp-trust-promotion')).toHaveLength(1);
  });

  it('shows the earliest proven restart when there is one', async () => {
    route.report = () => json(200, withPromotion(noPromotionFixture, { creditedHeld: 3, earliestCreditedAt: '2026-11-10T08:00:00.000Z' }));
    await mountBlock();
    const progress = screen.getByTestId('wisp-trust-promotion-progress');
    expect(progress).toHaveTextContent('Proven restarts: 3 of 20.');
    expect(progress).toHaveTextContent(`First proven restart: ${formatDate('2026-11-10T08:00:00.000Z')}.`);
  });

  const BLOCKED_SENTENCES: Record<(typeof WISP_PROMOTION_BLOCKED_REASONS)[number], string> = {
    not_pilot: 'Only restarting a service can be promoted for now.',
    has_failures: 'A promotion cannot be requested now: a fix in this period failed or did not hold.',
    below_assessment_threshold: 'Not enough proven restarts yet to request a promotion.',
    too_recent: 'The first proven restart is less than 14 days old, so a promotion cannot be requested yet.',
    already_promoted: 'This fix is already promoted.',
  };
  it.each(WISP_PROMOTION_BLOCKED_REASONS)('the blocked reason %s reads as a sentence and offers no request', async (blockedReason) => {
    route.report = () => json(200, blockedBody({ blockedReason }));
    const block = await mountBlock();
    expect(screen.getByTestId('wisp-trust-promotion-blocked')).toHaveTextContent(BLOCKED_SENTENCES[blockedReason]);
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expectPersonText(block);
  });

  it('eligible: Request promotion goes through runAction with the Wisp lane, then re-reads and shows the waiting request the server holds', async () => {
    route.report = () => json(200, requestableBody());
    const block = await mountBlock();
    expect(screen.queryByTestId('wisp-trust-promotion-blocked')).toBeNull();
    expect(screen.queryByTestId('wisp-trust-promotion-pending')).toBeNull();
    expect(screen.getByTestId('wisp-trust-promotion-second-person')).toBeTruthy();
    expectPersonText(block);
    route.report = () => json(200, pendingFixture.body);
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    expect(run.spy).toHaveBeenCalledTimes(1);
    expect(postsTo('/ai/agents/graduation/promote')).toEqual([
      { orgId: noPromotionFixture.body.data.orgId, kind: 'triage', opKey: RESTART, lane: 'wisp' },
    ]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: 'Promotion requested. It is waiting for a second person to approve it.',
    }));
    await waitFor(() => expect(reportGets()).toHaveLength(2));
    // Waiting, as the server says: who asked and when; the request is not offered again.
    const pending = pendingFixture.body.data.operations[0]!.promotion.pendingRequest;
    expect(await screen.findByTestId('wisp-trust-promotion-pending')).toHaveTextContent(
      `${pending.requestedBy} requested a promotion on ${formatDate(pending.requestedAt)}. It is waiting for a second person to approve it.`,
    );
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expectPersonText(screen.getByTestId('wisp-trust-promotion'));
  });

  it('a waiting request never sits beside an approved promotion: the page shows only what the server holds', async () => {
    route.report = () => json(200, requestableBody());
    await mountBlock();
    // The request is made and, by the next read, approved and granted.
    route.report = () => json(200, promotedFixture.body);
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    await waitFor(() => expect(reportGets()).toHaveLength(2));
    await screen.findByTestId('wisp-trust-promotion-current');
    expect(screen.queryByTestId('wisp-trust-promotion-pending')).toBeNull();
    expect(screen.getByTestId('wisp-trust-promotion')).not.toHaveTextContent('waiting for a second person');
  });

  it('a rejected or expired request: the next read offers Request again (nothing is remembered in the browser)', async () => {
    route.report = () => json(200, requestableBody());
    await mountBlock();
    // Rejected or expired by the re-read: the server holds nothing waiting.
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    await waitFor(() => expect(reportGets()).toHaveLength(2));
    expect(await screen.findByTestId('wisp-trust-promotion-request')).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-promotion-pending')).toBeNull();
  });

  const REFUSAL_SENTENCES: Record<string, { testId: string; text: string }> = {
    evidence_off: {
      testId: 'wisp-trust-promotion-evidence-off',
      text: 'Collecting proof is switched off on this server. New restarts are not proven, so a promotion cannot be requested.',
    },
    baseline_off: {
      testId: 'wisp-trust-promotion-baseline-off',
      text: 'A promotion can be requested only while your partner\'s triage agent is switched on and is the one this organization uses.',
    },
    no_second_person: {
      testId: 'wisp-trust-promotion-no-second-person',
      text: 'Nobody else here can approve a promotion, so you cannot request one.',
    },
  };
  it.each(Object.keys(REFUSAL_SENTENCES))('a request that cannot be made (%s) is not offered and the reason is said in words', async (requestRefusal) => {
    route.report = () => json(200, withPromotion(noPromotionFixture, { creditedHeld: 21, blockedReason: null, requestRefusal }));
    const block = await mountBlock();
    expect(screen.getByTestId(REFUSAL_SENTENCES[requestRefusal]!.testId)).toHaveTextContent(REFUSAL_SENTENCES[requestRefusal]!.text);
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expectPersonText(block);
  });

  it('with proof collection off (the real body), the row says so instead of asking for more proven restarts', async () => {
    // The route's real body, read with proof collection off: zero proven restarts, below the bar.
    expect(noPromotionFixture.body.data.operations[0]!.promotion.requestRefusal).toBe('evidence_off');
    route.report = () => json(200, noPromotionFixture.body);
    const block = await mountBlock();
    expect(screen.getByTestId('wisp-trust-promotion-evidence-off')).toHaveTextContent('Collecting proof is switched off on this server.');
    expect(screen.queryByTestId('wisp-trust-promotion-blocked')).toBeNull();
    expect(block).not.toHaveTextContent('Not enough proven restarts');
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expectPersonText(block);
  });

  it('a request waiting (the real body): who asked and when, no request offered, and no other reason said', async () => {
    route.report = () => json(200, pendingFixture.body);
    const block = await mountBlock();
    const pending = pendingFixture.body.data.operations[0]!.promotion.pendingRequest;
    expect(screen.getByTestId('wisp-trust-promotion-pending')).toHaveTextContent(
      `${pending.requestedBy} requested a promotion on ${formatDate(pending.requestedAt)}. It is waiting for a second person to approve it.`,
    );
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expect(screen.queryByTestId('wisp-trust-promotion-blocked')).toBeNull();
    expectPersonText(block);
  });

  it.each([
    ['an unknown key', { error: 'Unrecognized key: "lane"', details: { formErrors: ['Unrecognized key: "lane"'], fieldErrors: {} } }],
    ['a field error', { error: 'promotionId: Invalid uuid', details: { formErrors: [], fieldErrors: { promotionId: ['Invalid uuid'] } } }],
  ])('an older server refusing the request body (%s) is said in a plain sentence, never by its field names', async (_name, body) => {
    route.report = () => json(200, requestableBody());
    route.promote = () => json(400, body);
    await mountBlock();
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = showToast.mock.calls[0]![0] as { message: string; detail?: string; type: string };
    expect(toast).toMatchObject({ type: 'error', message: 'The server did not accept this request. It may be running an older version of Breeze.' });
    expect(JSON.stringify(toast)).not.toMatch(/lane|promotionId|Unrecognized|uuid/i);
  });

  it('an older server refusing the removal body is said in a plain sentence, never by its field names', async () => {
    route.report = () => json(200, promotedFixture.body);
    route.revoke = () => json(400, { error: 'Unrecognized keys: "lane", "promotionId"', details: { formErrors: ['Unrecognized keys: "lane", "promotionId"'], fieldErrors: {} } });
    await mountBlock();
    fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
    await screen.findByTestId('wisp-trust-promotion-remove-dialog');
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-confirm')); });
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = showToast.mock.calls[0]![0] as { message: string };
    expect(toast).toMatchObject({ type: 'error', message: 'The server did not accept this request. It may be running an older version of Breeze.' });
    expect(JSON.stringify(toast)).not.toMatch(/lane|promotionId|Unrecognized/i);
  });

  it('any other refusal the page does not know is said with the plain fallback, never verbatim', async () => {
    route.report = () => json(200, requestableBody());
    route.promote = () => json(403, { error: 'Some server sentence with internal_token detail' });
    await mountBlock();
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'error', message: "Couldn't request the promotion." });
  });

  it('a refused request is said in words, never by its code, and nothing is shown as requested', async () => {
    route.report = () => json(200, requestableBody());
    route.promote = () => json(409, { error: 'wisp_evidence_disabled' });
    await mountBlock();
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = showToast.mock.calls[0]![0] as { message: string; type: string };
    expect(toast).toMatchObject({ type: 'error', message: 'Promotions are switched off on this server.' });
    expect(screen.queryByTestId('wisp-trust-promotion-pending')).toBeNull();
    expect(screen.getByTestId('wisp-trust-promotion-request')).toBeTruthy();
  });

  it('a refused request re-reads the report, so the page shows what the server now holds (another person asked first)', async () => {
    let reads = 0;
    route.report = () => { reads += 1; return json(200, reads === 1 ? requestableBody() : pendingFixture.body); };
    route.promote = () => json(409, { error: 'no_eligible_approvers' });
    await mountBlock();
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    await waitFor(() => expect(reportGets()).toHaveLength(2));
    expect(await screen.findByTestId('wisp-trust-promotion-pending')).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
  });

  it.each(['no_eligible_approvers', 'no_eligible_approvers_site_ceiling'])(
    'a request nobody else can approve (%s) says so in words; nothing is shown as requested and Request stays',
    async (code) => {
      route.report = () => json(200, requestableBody());
      route.promote = () => json(409, { error: code });
      await mountBlock();
      await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
      await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
      expect(showToast.mock.calls[0]![0]).toMatchObject({
        type: 'error',
        message: 'No second person can approve this promotion here, so it was not requested.',
      });
      expect(screen.queryByTestId('wisp-trust-promotion-pending')).toBeNull();
      expect(screen.getByTestId('wisp-trust-promotion-request')).toBeTruthy();
    },
  );

  it('an expired session (401) toasts nothing: the sign-in redirect handles it', async () => {
    route.report = () => json(200, requestableBody());
    route.promote = () => json(401, { error: 'Unauthorized' });
    await mountBlock();
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-request')); });
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.queryByTestId('wisp-trust-promotion-pending')).toBeNull();
  });

  it('a valid promotion: who promoted it and when, that unattended action is off, and no request', async () => {
    route.report = () => json(200, promotedFixture.body);
    const block = await mountBlock();
    const current = promotedFixture.body.data.operations[0]!.promotion.current;
    expect(screen.getByTestId('wisp-trust-promotion-current')).toHaveTextContent(
      `Promoted by Requesting operator and Approving operator on ${formatDate(current.promotedAt)}. Unattended action is off.`,
    );
    expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
    expect(screen.getByTestId('wisp-trust-promotion-remove')).toBeTruthy();
    // The promotion block owns the promoted statement; the older policy sentence would contradict "unattended action is off".
    expect(screen.getByTestId('wisp-trust-bar-0')).not.toHaveTextContent('decisions by policy');
    expectPersonText(block);
  });

  it('Remove promotion asks first; Cancel sends nothing', async () => {
    route.report = () => json(200, promotedFixture.body);
    await mountBlock();
    fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
    const dialog = await screen.findByTestId('wisp-trust-promotion-remove-dialog');
    expectPersonText(dialog);
    fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-cancel'));
    await waitFor(() => expect(screen.queryByTestId('wisp-trust-promotion-remove-dialog')).toBeNull());
    expect(postsTo('/ai/agents/graduation/revoke')).toEqual([]);
    expect(run.spy).not.toHaveBeenCalled();
  });

  it('Remove promotion, confirmed, goes through runAction with the shown promotion id and re-reads', async () => {
    route.report = () => json(200, promotedFixture.body);
    await mountBlock();
    fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
    await screen.findByTestId('wisp-trust-promotion-remove-dialog');
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-confirm')); });
    expect(run.spy).toHaveBeenCalledTimes(1);
    expect(postsTo('/ai/agents/graduation/revoke')).toEqual([
      { orgId: promotedFixture.body.data.orgId, opKey: RESTART, lane: 'wisp', promotionId: PROMOTED_ID },
    ]);
    await waitFor(() => expect(reportGets()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByTestId('wisp-trust-promotion-remove-dialog')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Promotion removed.' }));
  });

  it('a reason typed for the removal is sent, trimmed', async () => {
    route.report = () => json(200, promotedFixture.body);
    await mountBlock();
    fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
    await screen.findByTestId('wisp-trust-promotion-remove-dialog');
    fireEvent.change(screen.getByTestId('wisp-trust-promotion-remove-reason'), { target: { value: '  Restarts on the kiosk failed twice  ' } });
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-confirm')); });
    expect(postsTo('/ai/agents/graduation/revoke')).toEqual([
      { orgId: promotedFixture.body.data.orgId, opKey: RESTART, lane: 'wisp', promotionId: PROMOTED_ID, reason: 'Restarts on the kiosk failed twice' },
    ]);
  });

  it('a removal someone else already made is said in words and re-reads what is current', async () => {
    route.report = () => json(200, promotedFixture.body);
    route.revoke = () => json(409, { error: 'already_revoked' });
    await mountBlock();
    fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
    await screen.findByTestId('wisp-trust-promotion-remove-dialog');
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-confirm')); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Someone already removed this promotion.' })));
    await waitFor(() => expect(reportGets()).toHaveLength(2));
  });

  const ENDED_SENTENCES: Record<(typeof WISP_PROMOTION_INVALID_BY)[number], string> = {
    revoked: 'It was removed.',
    adverse_after: 'A failure after the promotion ended it.',
    baseline_replaced: 'The agent it was granted to has been replaced.',
  };
  it.each(WISP_PROMOTION_INVALID_BY)('a promotion ended by %s says why, and offers removal only while it was never removed', async (invalidBy) => {
    const current = { ...invalidFixture.body.data.operations[0]!.promotion.current, valid: false, invalidBy };
    const requestRefusal = invalidBy === 'revoked' ? 'blocked' : 'promotion_not_removed';
    route.report = () => json(200, withPromotion(invalidFixture, { current, requestRefusal }));
    const block = await mountBlock();
    const sentence = screen.getByTestId('wisp-trust-promotion-current');
    expect(sentence).toHaveTextContent(`Promoted by Requesting operator and Approving operator on ${formatDate(current.promotedAt)}. This promotion no longer counts.`);
    expect(sentence).toHaveTextContent(ENDED_SENTENCES[invalidBy]);
    expect(sentence).not.toHaveTextContent('Unattended action is off');
    // An ended promotion that was never removed blocks every new one until it
    // is removed, so its removal is offered; a removed one has nothing left to remove.
    if (invalidBy === 'revoked') {
      expect(screen.queryByTestId('wisp-trust-promotion-remove')).toBeNull();
      expect(screen.queryByTestId('wisp-trust-promotion-remove-first')).toBeNull();
    } else {
      expect(screen.getByTestId('wisp-trust-promotion-remove')).toBeTruthy();
      expect(screen.getByTestId('wisp-trust-promotion-remove-first')).toHaveTextContent('Remove this promotion before requesting a new one.');
    }
    expectPersonText(block);
  });

  it.each(['adverse_after', 'baseline_replaced'] as const)(
    'an ended promotion (%s) that was never removed: Remove names it, and Request is not offered',
    async (invalidBy) => {
      const current = { ...invalidFixture.body.data.operations[0]!.promotion.current, valid: false, invalidBy };
      route.report = () => json(200, withPromotion(invalidFixture, { current, blockedReason: null, creditedHeld: 21, requestRefusal: 'promotion_not_removed' }));
      await mountBlock();
      expect(screen.queryByTestId('wisp-trust-promotion-request')).toBeNull();
      fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove'));
      await screen.findByTestId('wisp-trust-promotion-remove-dialog');
      await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-promotion-remove-confirm')); });
      expect(postsTo('/ai/agents/graduation/revoke')).toEqual([
        { orgId: invalidFixture.body.data.orgId, opKey: RESTART, lane: 'wisp', promotionId: INVALID_ID },
      ]);
    },
  );

  it('a removed promotion does not hold back a new request', async () => {
    const current = { ...invalidFixture.body.data.operations[0]!.promotion.current, valid: false, invalidBy: 'revoked' };
    route.report = () => json(200, withPromotion(invalidFixture, { current, blockedReason: null, creditedHeld: 21, requestRefusal: null }));
    await mountBlock();
    expect(screen.getByTestId('wisp-trust-promotion-request')).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-promotion-remove')).toBeNull();
  });

  it('the real ended-by-a-failure body reads "A failure after the promotion ended it."', async () => {
    route.report = () => json(200, invalidFixture.body);
    await mountBlock();
    expect(screen.getByTestId('wisp-trust-promotion-current')).toHaveTextContent('A failure after the promotion ended it.');
  });

  it('a viewer who cannot manage AI agents sees the standing but no request or removal', async () => {
    viewer.canWrite = false;
    route.report = () => json(200, promotedFixture.body);
    await mountBlock();
    expect(screen.getByTestId('wisp-trust-promotion-current')).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-promotion-remove')).toBeNull();
    expect(screen.getByTestId('wisp-trust-promotion-no-write')).toHaveTextContent('Only people who can manage AI agents');
  });

  it('the pilot row never shows the older policy sentence, even when its promotion cannot be read, and says so once in the console', async () => {
    // The real promoted body (its graduation says promoted), with a promotion this build cannot read (since W03b a boolean `actingAvailable` is valid, so a non-boolean is the unreadable one).
    const body = withPromotion(promotedFixture, { actingAvailable: 'sometimes' }) as Body;
    const row0 = (body.data.operations as Array<Record<string, unknown>>)[0]!;
    expect(row0.opKey).toBe(RESTART);
    expect(row0.graduation).toMatchObject({ promoted: true });
    route.report = () => json(200, body);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      render(<WispTrustSection window={30} />);
      const bar = await screen.findByTestId('wisp-trust-bar-0');
      expect(screen.queryByTestId('wisp-trust-promotion')).toBeNull();
      expect(bar).not.toHaveTextContent('decisions by policy');
      const notes = warn.mock.calls.filter(([line]) => String(line).startsWith('[wisp-trust]'));
      expect(notes).toHaveLength(1);
      expect(JSON.stringify(notes)).not.toContain(RESTART);
    } finally {
      warn.mockRestore();
    }
  });

  it('an older API without a promotion renders no promotion block', async () => {
    const body = clone(noPromotionFixture.body) as Body;
    delete (body.data.operations as Array<Record<string, unknown>>)[0]!.promotion;
    route.report = () => json(200, body);
    render(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-row-0');
    expect(screen.queryByTestId('wisp-trust-promotion')).toBeNull();
  });
});
