import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WispAdverseAttemptDto, WispTrustCounts, WispTrustReportDto } from '@breeze/shared';
import { WISP_TRUST_COUNT_KEYS } from '@/lib/wispTrustReport';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const org = vi.hoisted(() => ({ currentOrgId: null as string | null }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel: (s: unknown) => unknown) => sel({ currentOrgId: org.currentOrgId }) }));
const showToast = vi.fn();
vi.mock('@/components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const tierMock = vi.hoisted(() => ({ discoverReauthTier: vi.fn() }));
vi.mock('@/lib/reauthTier', () => tierMock);
const mint = vi.hoisted(() => ({ mintStepUpGrant: vi.fn() }));
vi.mock('@/lib/mfaStepUp', async (importOriginal) => ({ ...(await importOriginal<object>()), mintStepUpGrant: mint.mintStepUpGrant }));

const { fetchWithAuth } = await import('../../stores/auth');
const { StepUpMintError } = await import('@/lib/mfaStepUp');
const { default: WispTrustSection } = await import('./WispTrustSection');
const fetchMock = vi.mocked(fetchWithAuth);

const ORG = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RESTART = 'manage_services:restart';
const OTHER = 'execute_command:script';

const counts = (seed = 1): WispTrustCounts =>
  Object.fromEntries(WISP_TRUST_COUNT_KEYS.map((k, i) => [k, seed * 100 + i])) as unknown as WispTrustCounts;

const report = (extra: Partial<WispTrustReportDto> = {}): WispTrustReportDto => ({
  orgId: ORG, windowDays: 30, generatedAt: '2026-12-01T10:00:00.000Z',
  totals: counts(9),
  operations: [
    { opKey: RESTART, counts: counts(1), graduation: { assessmentVerified: 3, bar: 25, blockedReason: 'below_assessment_threshold', promoted: false }, adverseCount: 2 },
    { opKey: OTHER, counts: counts(2), graduation: null, adverseCount: 0 },
  ],
  unclassified: 0, legacyRowsOmitted: 0, ...extra,
});

const attempt = (n: number, extra: Partial<WispAdverseAttemptDto> = {}): WispAdverseAttemptDto => ({
  intentId: id(n), opKey: RESTART, kind: 'failed',
  // Microseconds and an offset: the acknowledgement must echo this exactly.
  adverseAt: `2026-12-01T09:0${n % 10}:00.123456+00:00`, deviceName: `KIOSK-0${n}`, ...extra,
});

const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;

type Route = { report: () => Response; pages: Array<() => Response>; ack: () => Response };
let route: Route;
const gets = (path: string) => fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith(path) && !(init as RequestInit | undefined)?.method);
const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  org.currentOrgId = ORG;
  let page = 0;
  route = {
    report: () => json(200, { data: report() }),
    pages: [() => json(200, { data: { items: [attempt(1), attempt(2, { kind: 'did_not_hold' })], next: null } })],
    ack: () => json(200, { data: { acknowledged: [id(1)], alreadyAcknowledged: [], stillSuspended: false } }),
  };
  fetchMock.mockImplementation(async (url, init) => {
    const u = String(url);
    if ((init as RequestInit | undefined)?.method === 'POST') return route.ack();
    if (u.startsWith('/ai/agents/wisp-trust/suspensions')) {
      if (!u.includes('cursor=')) page = 0;
      const next = route.pages[Math.min(page, route.pages.length - 1)];
      page += 1;
      return next();
    }
    if (u.startsWith('/ai/agents/wisp-trust?')) return route.report();
    throw new Error(`unexpected ${u}`);
  });
  tierMock.discoverReauthTier.mockResolvedValue('totp');
  mint.mintStepUpGrant.mockResolvedValue('grant-1');
});

const mount = async () => {
  render(<WispTrustSection window={30} />);
  await screen.findByTestId('wisp-trust-totals');
  await screen.findByTestId('wisp-trust-suspended');
};

/** Text a person reads: never a key, an op key, a uuid or a `snake_case` code. */
const expectPersonText = (el: HTMLElement) => {
  const text = el.textContent ?? '';
  expect(text).not.toMatch(/aiAgentsPage\./);
  expect(text).not.toContain(RESTART);
  expect(text).not.toContain(OTHER);
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
};

const openAck = async (groupIndex = 0) => {
  fireEvent.click(screen.getByTestId(`wisp-trust-ack-${groupIndex}`));
  await screen.findByTestId('wisp-trust-ack-code');
};
const fillAndConfirm = async (reason = '  Checked the spooler logs  ', code = '123456') => {
  fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: reason } });
  fireEvent.change(screen.getByTestId('wisp-trust-ack-code'), { target: { value: code } });
  await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-ack-confirm')); });
};

describe('WispTrustSection: the report', () => {
  it('asks for a single organization when none is chosen, and reads nothing', async () => {
    org.currentOrgId = null;
    render(<WispTrustSection window={30} />);
    expect(screen.getByTestId('wisp-trust-no-org')).toHaveTextContent('Choose an organization');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the report for the chosen organization and window', async () => {
    render(<WispTrustSection window={90} />);
    await screen.findByTestId('wisp-trust-totals');
    expect(gets('/ai/agents/wisp-trust?')[0][0]).toBe(`/ai/agents/wisp-trust?orgId=${ORG}&window=90`);
    expect(gets('/ai/agents/wisp-trust/suspensions')[0][0]).toBe(`/ai/agents/wisp-trust/suspensions?orgId=${ORG}`);
  });

  it('lists every count the contract defines, per operation and in total', async () => {
    await mount();
    for (const [prefix, seed] of [['wisp-trust-totals', 9], ['wisp-trust-row-0', 1], ['wisp-trust-row-1', 2]] as const) {
      WISP_TRUST_COUNT_KEYS.forEach((key, i) => {
        const cell = screen.getByTestId(`${prefix}-count-${key}`);
        expect(cell).toHaveTextContent(String(seed * 100 + i));
        expect(cell.textContent).not.toMatch(/aiAgentsPage\./);
      });
    }
  });

  it('names each kind of fix in words, never by its key, and says which are paused', async () => {
    await mount();
    expect(screen.getByTestId('wisp-trust-row-label-0')).toHaveTextContent('Restart a service');
    expect(screen.getByTestId('wisp-trust-row-label-1')).toHaveTextContent('Other fix 1');
    expect(screen.getByTestId('wisp-trust-row-paused-0')).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-row-paused-1')).toBeNull();
    expect(screen.getByTestId('wisp-trust-bar-0')).toHaveTextContent('3 of 25 verified fixes');
    expect(screen.getByTestId('wisp-trust-bar-0')).toHaveTextContent('Not enough verified fixes yet.');
    expectPersonText(screen.getByTestId('wisp-trust-section'));
  });

  it('says plainly when older proposals are not sorted or not counted', async () => {
    route.report = () => json(200, { data: report({ unclassified: 2, legacyRowsOmitted: 7 }) });
    await mount();
    expect(screen.getByTestId('wisp-trust-unclassified')).toHaveTextContent('2');
    expect(screen.getByTestId('wisp-trust-legacy-omitted')).toHaveTextContent('7');
  });

  it.each([
    ['both reads', true, true],
    ['the report alone', true, false],
    ['the paused list alone', false, true],
  ])('a site-restricted caller (%s withheld) sees the withheld sentence, no device name and no error', async (_label, reportWithheld, pagesWithheld) => {
    if (reportWithheld) route.report = () => json(200, { data: { withheld: 'site_restricted' } });
    if (pagesWithheld) route.pages = [() => json(200, { data: { withheld: 'site_restricted' } })];
    render(<WispTrustSection window={30} />);
    const withheld = await screen.findByTestId('wisp-trust-withheld');
    expect(withheld).toHaveTextContent('shown only to people who can see the whole organization');
    expect(screen.queryByTestId('wisp-trust-error')).toBeNull();
    expect(screen.getByTestId('wisp-trust-section').textContent).not.toMatch(/KIOSK/);
  });

  it('an older API (404) shows the error state with a retry, never zeros', async () => {
    route.report = () => json(404, { error: 'Not found' });
    render(<WispTrustSection window={30} />);
    expect(await screen.findByTestId('wisp-trust-error')).toHaveTextContent("Couldn't load Wisp's record.");
    expect(screen.queryByTestId('wisp-trust-totals')).toBeNull();
    route.report = () => json(200, { data: report() });
    fireEvent.click(screen.getByTestId('wisp-trust-retry'));
    await screen.findByTestId('wisp-trust-totals');
  });

  it('a malformed report is an error, not an empty record', async () => {
    route.report = () => json(200, { data: { ...report(), totals: { proposed: -1 } } });
    render(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-error');
    expect(screen.queryByTestId('wisp-trust-empty')).toBeNull();
  });
});

describe('WispTrustSection: paused fixes', () => {
  it('lists each paused attempt with its device and time in words', async () => {
    await mount();
    const group = screen.getByTestId('wisp-trust-suspended-0');
    expect(group).toHaveTextContent('Restart a service');
    expect(group).toHaveTextContent('Paused:');
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toHaveTextContent(/Failed after it was sent, on KIOSK-01/);
    expect(screen.getByTestId(`wisp-trust-attempt-${id(2)}`)).toHaveTextContent(/Did not hold, on KIOSK-02/);
    expectPersonText(screen.getByTestId('wisp-trust-suspended'));
  });

  it('an attempt on a device that is gone says so', async () => {
    route.pages = [() => json(200, { data: { items: [attempt(1, { deviceName: null })], next: null } })];
    await mount();
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toHaveTextContent('a device that is no longer listed');
  });

  it('nothing paused says so', async () => {
    route.pages = [() => json(200, { data: { items: [], next: null } })];
    await mount();
    expect(screen.getByTestId('wisp-trust-suspended-none')).toHaveTextContent('No fix is paused.');
  });

  it('pages with the cursor the server gave; a later page arrives unticked', async () => {
    route.pages = [
      () => json(200, { data: { items: [attempt(1)], next: { adverseAt: attempt(1).adverseAt, intentId: id(1) } } }),
      () => json(200, { data: { items: [attempt(3)], next: null } }),
    ];
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-suspended-more'));
    await screen.findByTestId(`wisp-trust-attempt-${id(3)}`);
    const urls = gets('/ai/agents/wisp-trust/suspensions').map(([u]) => String(u));
    expect(urls[1]).toBe(`/ai/agents/wisp-trust/suspensions?orgId=${ORG}&cursor=${encodeURIComponent(`${attempt(1).adverseAt}|${id(1)}`)}`);
    expect(screen.getByTestId(`wisp-trust-attempt-select-${id(1)}`)).toBeChecked();
    expect(screen.getByTestId(`wisp-trust-attempt-select-${id(3)}`)).not.toBeChecked();
    expect(screen.queryByTestId('wisp-trust-suspended-more')).toBeNull();
  });

  it('at most 50 can be ticked for one acknowledgement', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => attempt(i + 1));
    route.pages = [
      () => json(200, { data: { items: fifty, next: { adverseAt: fifty[49].adverseAt, intentId: fifty[49].intentId } } }),
      () => json(200, { data: { items: [attempt(51)], next: null } }),
    ];
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-suspended-more'));
    const extra = await screen.findByTestId(`wisp-trust-attempt-select-${id(51)}`);
    expect(extra).toBeDisabled();
    fireEvent.click(screen.getByTestId(`wisp-trust-attempt-select-${id(1)}`));
    expect(extra).not.toBeDisabled();
  });
});

describe('WispTrustSection: acknowledging failures', () => {
  it('asks for the step-up with exactly the ticked attempts and the reason, then posts the same with the grant', async () => {
    route.pages = [() => json(200, { data: { items: [attempt(1), attempt(2, { kind: 'did_not_hold' }), attempt(3)], next: null } })];
    await mount();
    fireEvent.click(screen.getByTestId(`wisp-trust-attempt-select-${id(2)}`)); // untick
    await openAck();
    const dialog = screen.getByTestId('wisp-trust-ack-dialog');
    expect(within(dialog).getByTestId(`wisp-trust-ack-attempt-${id(1)}`)).toHaveTextContent('KIOSK-01');
    expect(within(dialog).queryByTestId(`wisp-trust-ack-attempt-${id(2)}`)).toBeNull();
    expectPersonText(dialog);
    await fillAndConfirm();

    const shown = [
      { intentId: id(1), kind: 'failed', adverseAt: attempt(1).adverseAt },
      { intentId: id(3), kind: 'failed', adverseAt: attempt(3).adverseAt },
    ];
    expect(mint.mintStepUpGrant).toHaveBeenCalledTimes(1);
    expect(mint.mintStepUpGrant).toHaveBeenCalledWith({
      operation: 'wisp_acknowledge_failures',
      resource: { orgId: ORG, opKey: RESTART, attempts: shown, reason: 'Checked the spooler logs' },
      reauth: { method: 'totp', code: '123456' },
    });
    expect(posts()).toHaveLength(1);
    const [url, init] = posts()[0];
    expect(url).toBe('/ai/agents/wisp-trust/acknowledge');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      orgId: ORG, opKey: RESTART, attempts: shown, reason: 'Checked the spooler logs', stepUpGrantId: 'grant-1',
    });
  });

  it('the step-up is asked for at the moment of the action, not before', async () => {
    await mount();
    await openAck();
    expect(mint.mintStepUpGrant).not.toHaveBeenCalled();
    await fillAndConfirm();
    expect(mint.mintStepUpGrant).toHaveBeenCalledTimes(1);
    const postIndex = fetchMock.mock.calls.findIndex(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(mint.mintStepUpGrant.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[postIndex]);
  });

  it('a reason is required', async () => {
    await mount();
    await openAck();
    fireEvent.change(screen.getByTestId('wisp-trust-ack-code'), { target: { value: '123456' } });
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: '   ' } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: 'ok' } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).not.toBeDisabled();
  });

  it('without a second factor it cannot be done, and says how to set one up', async () => {
    tierMock.discoverReauthTier.mockResolvedValue('password');
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    expect(await screen.findByTestId('wisp-trust-ack-no-factor')).toHaveTextContent('needs a second factor');
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: 'ok' } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
  });

  it('after it, the section re-reads: an attempt that is still adverse stays listed as needing acknowledgement', async () => {
    await mount();
    // The server acknowledged one; another failure (id 7) arrived meanwhile and id 2 is still there.
    route.ack = () => json(200, { data: { acknowledged: [id(1)], alreadyAcknowledged: [], stillSuspended: true } });
    route.pages = [() => json(200, { data: { items: [attempt(2, { kind: 'did_not_hold' }), attempt(7)], next: null } })];
    await openAck();
    await fillAndConfirm();
    await screen.findByTestId(`wisp-trust-attempt-${id(7)}`);
    expect(screen.getByTestId(`wisp-trust-attempt-${id(2)}`)).toBeTruthy();
    expect(screen.queryByTestId(`wisp-trust-attempt-${id(1)}`)).toBeNull();
    expect(gets('/ai/agents/wisp-trust?')).toHaveLength(2);
    expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(2);
    expect(screen.getByTestId('wisp-trust-ack-notice')).toHaveTextContent('still paused');
    expect(screen.queryByTestId('wisp-trust-ack-dialog')).toBeNull();
  });

  it('the list is never trimmed by the click alone: what the server returns is what is shown', async () => {
    await mount();
    // The server says both were acknowledged but its list still holds id 1.
    route.ack = () => json(200, { data: { acknowledged: [id(1), id(2)], alreadyAcknowledged: [], stillSuspended: false } });
    route.pages = [() => json(200, { data: { items: [attempt(1)], next: null } })];
    await openAck();
    await fillAndConfirm();
    await waitFor(() => expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(2));
    expect(await screen.findByTestId(`wisp-trust-attempt-${id(1)}`)).toBeTruthy();
  });

  it('someone else acknowledged some first: says so', async () => {
    await mount();
    route.ack = () => json(200, { data: { acknowledged: [id(1)], alreadyAcknowledged: [id(2)], stillSuspended: false } });
    await openAck();
    await fillAndConfirm();
    expect(await screen.findByTestId('wisp-trust-ack-notice')).toHaveTextContent('Someone else had already acknowledged 1');
  });

  it('a list that changed since it was shown (409) is refused: the dialog says so and the section is unchanged until reload', async () => {
    await mount();
    route.ack = () => json(409, { error: 'Not as shown', code: 'not_as_shown' });
    await openAck();
    await fillAndConfirm();
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('Something changed since you opened this list. Reload and review again.');
    expect(showToast).not.toHaveBeenCalled();
    expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(1);
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-ack-confirm')).toBeNull();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-reload'));
    await waitFor(() => expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(2));
    expect(screen.queryByTestId('wisp-trust-ack-dialog')).toBeNull();
  });

  it('a refused step-up (403) asks for a new code and leaves the section unchanged', async () => {
    await mount();
    route.ack = () => json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
    await openAck();
    await fillAndConfirm();
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('confirm it is you again');
    expect(screen.getByTestId('wisp-trust-ack-code')).toHaveValue('');
    expect(showToast).not.toHaveBeenCalled();
    expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(1);
  });

  it('a wrong code never reaches the acknowledgement', async () => {
    mint.mintStepUpGrant.mockRejectedValue(new StepUpMintError('invalid_factor', 'bad', 400, 'mfa_proof_invalid'));
    await mount();
    await openAck();
    await fillAndConfirm();
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('That code did not work');
    expect(posts()).toHaveLength(0);
  });

  it('a failed acknowledgement is reported and leaves the section unchanged', async () => {
    await mount();
    route.ack = () => json(500, { error: 'boom' });
    await openAck();
    await fillAndConfirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('wisp-trust-ack-dialog')).toBeTruthy();
    expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(1);
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toBeTruthy();
  });

  it('a 200 with { success: false } is a failure, not an acknowledgement', async () => {
    await mount();
    route.ack = () => json(200, { success: false, error: 'nope' });
    await openAck();
    await fillAndConfirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(1);
  });
});
