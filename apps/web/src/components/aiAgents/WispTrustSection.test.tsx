import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WISP_ASSESSMENT_BLOCKED_REASONS } from '@breeze/shared';
import type { WispAdverseAttemptDto, WispTrustCounts, WispTrustReportDto } from '@breeze/shared';
import { WISP_TRUST_COUNT_KEYS } from '@/lib/wispTrustReport';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const org = vi.hoisted(() => ({ currentOrgId: null as string | null }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel: (s: unknown) => unknown) => sel({ currentOrgId: org.currentOrgId }) }));
const showToast = vi.fn();
vi.mock('@/components/shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const tierMock = vi.hoisted(() => ({ discoverReauthTier: vi.fn() }));
vi.mock('@/lib/reauthTier', async (importOriginal) => ({ ...(await importOriginal<object>()), discoverReauthTier: tierMock.discoverReauthTier }));
const viewer = vi.hoisted(() => ({ canWrite: true, scope: 'organization' as 'organization' | 'partner' | 'system' | null }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => resource === 'ai_agents' && action === 'write' && viewer.canWrite }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: viewer.scope, orgId: null, partnerId: null } }),
}));
const wispServer = vi.hoisted(() => ({ state: 'on' as 'loading' | 'on' | 'off' | 'error' }));
vi.mock('@/lib/wispVisibility', () => ({ useWispServerState: () => wispServer.state }));
const mint = vi.hoisted(() => ({ mintStepUpGrant: vi.fn() }));
vi.mock('@/lib/mfaStepUp', async (importOriginal) => ({ ...(await importOriginal<object>()), mintStepUpGrant: mint.mintStepUpGrant }));

const { fetchWithAuth } = await import('../../stores/auth');
const { StepUpMintError } = await import('@/lib/mfaStepUp');
const { ReauthDiscoveryError } = await import('@/lib/reauthTier');
// The routes' real error bodies (apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts).
const { default: notAsShownFixture } = await import('@/lib/__fixtures__/wispTrust/acknowledge-409-not-as-shown.json');
const { default: stepUpRequiredFixture } = await import('@/lib/__fixtures__/wispTrust/acknowledge-403-step-up-required.json');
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
    { opKey: RESTART, counts: counts(1), graduation: { assessmentVerified: 3, bar: 25, blockedReason: 'below_assessment_threshold', promoted: false }, adverseCount: 2, promotion: null },
    { opKey: OTHER, counts: counts(2), graduation: null, adverseCount: 0, promotion: null },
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
  viewer.canWrite = true;
  viewer.scope = 'organization';
  wispServer.state = 'on';
  let page = 0;
  route = {
    report: () => json(200, { data: report() }),
    pages: [() => json(200, { data: { items: [attempt(1), attempt(2, { kind: 'did_not_hold' })], next: null } })],
    ack: () => json(200, { data: { acknowledged: [id(1)], alreadyAcknowledged: [], stillSuspended: false } }),
  };
  fetchMock.mockImplementation(async (url, init) => {
    const u = String(url);
    if ((init as RequestInit | undefined)?.method === 'POST') return route.ack();
    if (u.startsWith('/wisp/grants')) return json(404, { error: 'not found' });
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
  it('does not ask for grants when the server has Wisp off, and still reads the report (#13579)', async () => {
    wispServer.state = 'off';
    await mount();
    expect(gets('/wisp/grants')).toHaveLength(0);
    expect(gets('/ai/agents/wisp-trust?')).toHaveLength(1);
  });

  it('still asks for grants when the availability answer failed (error)', async () => {
    wispServer.state = 'error';
    await mount();
    expect(gets('/wisp/grants').length).toBeGreaterThan(0);
  });

  it('asks nothing until the availability answer arrives', async () => {
    wispServer.state = 'loading';
    render(<WispTrustSection window={30} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks for grants when the server has Wisp on', async () => {
    await mount();
    expect(gets('/wisp/grants').length).toBeGreaterThan(0);
  });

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

  it('labels the never-sent count apart from "failed after it was sent", and renders an older API with no such count as 0', async () => {
    const older = (seed: number) => {
      const c: Record<string, number> = { ...counts(seed) };
      delete c.notRunOther;
      return c as unknown as WispTrustCounts;
    };
    route.report = () => json(200, { data: report({
      totals: older(9),
      operations: [{ opKey: RESTART, counts: older(1), graduation: null, adverseCount: 0, promotion: null }],
    }) });
    await mount();
    const other = screen.getByTestId('wisp-trust-totals-count-notRunOther');
    expect(other).toHaveTextContent('Approved, not run for another reason');
    expect(other.querySelector('dd')).toHaveTextContent(/^0$/);
    expect(screen.getByTestId('wisp-trust-totals-count-failed')).toHaveTextContent('Failed after it was sent');
    expect(screen.getByTestId('wisp-trust-row-0-count-notRunOther').querySelector('dd')).toHaveTextContent(/^0$/);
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

  it.each(WISP_ASSESSMENT_BLOCKED_REASONS)('the blocked reason %s reads as a sentence, never a key', async (blockedReason) => {
    route.report = () => json(200, { data: report({
      operations: [{ opKey: RESTART, counts: counts(1), graduation: { assessmentVerified: 1, bar: 25, blockedReason, promoted: false }, adverseCount: 0, promotion: null }],
    }) });
    await mount();
    const bar = screen.getByTestId('wisp-trust-bar-0');
    expectPersonText(bar);
    expect(bar.textContent).not.toContain(blockedReason);
  });

  it('a promoted kind of fix says people approved it for policy decisions', async () => {
    route.report = () => json(200, { data: report({
      operations: [{ opKey: OTHER, counts: counts(1), graduation: { assessmentVerified: 30, bar: 25, blockedReason: null, promoted: true }, adverseCount: 0, promotion: null }],
    }) });
    await mount();
    expect(screen.getByTestId('wisp-trust-bar-0')).toHaveTextContent('People have approved this fix for decisions by policy.');
  });

  it('the pilot restart never says it, even with no promotion block (that block owns its promotion)', async () => {
    route.report = () => json(200, { data: report({
      operations: [{ opKey: RESTART, counts: counts(1), graduation: { assessmentVerified: 30, bar: 25, blockedReason: null, promoted: true }, adverseCount: 0, promotion: null }],
    }) });
    await mount();
    expect(screen.getByTestId('wisp-trust-bar-0')).toHaveTextContent('30 of 25 verified fixes');
    expect(screen.getByTestId('wisp-trust-bar-0')).not.toHaveTextContent('decisions by policy');
  });

  it('a promoted kind of fix still shows Wisp\'s own count against the bar and what holds it back', async () => {
    route.report = () => json(200, { data: report({
      operations: [{ opKey: OTHER, counts: counts(1), graduation: { assessmentVerified: 0, bar: 25, blockedReason: 'has_failures', promoted: true }, adverseCount: 0, promotion: null }],
    }) });
    await mount();
    const bar = screen.getByTestId('wisp-trust-bar-0');
    expect(bar).toHaveTextContent('People have approved this fix for decisions by policy.');
    expect(bar).toHaveTextContent('0 of 25 verified fixes');
    expect(bar).toHaveTextContent('Held back: a recent attempt failed or did not hold.');
  });

  it('a kind of fix the page could not read is said, not hidden', async () => {
    route.report = () => json(200, { data: { ...report(), operations: [...report().operations, { opKey: '', counts: counts(3), graduation: null, adverseCount: 1 }] } });
    await mount();
    expect(screen.getByTestId('wisp-trust-dropped-operations')).toHaveTextContent('could not be shown');
  });

  it('an empty period still says when older proposals are not counted', async () => {
    route.report = () => json(200, { data: report({ totals: { ...counts(0), proposed: 0 }, operations: [], legacyRowsOmitted: 4 }) });
    render(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-empty');
    expect(screen.getByTestId('wisp-trust-legacy-omitted')).toHaveTextContent('4');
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
    await waitFor(() => expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(1));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(withheld).toHaveTextContent('shown only to people who can see the whole organization');
    expect(screen.queryByTestId('wisp-trust-totals')).toBeNull();
    expect(screen.queryByTestId('wisp-trust-suspended')).toBeNull();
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

  it('attempts the page could not read never leave it saying nothing is paused', async () => {
    route.pages = [() => json(200, { data: { items: [{ ...attempt(1), kind: 'cosmic' }], next: null } })];
    await mount();
    expect(screen.queryByTestId('wisp-trust-suspended-none')).toBeNull();
    expect(screen.getByTestId('wisp-trust-suspended-incomplete')).toHaveTextContent('could not be shown');
    fireEvent.click(screen.getByTestId('wisp-trust-suspended-retry'));
    await waitFor(() => expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(2));
  });

  it('an empty paused list while the report says a fix is paused is not "nothing paused"', async () => {
    route.pages = [() => json(200, { data: { items: [], next: null } })];
    await mount(); // the default report has adverseCount 2 on the restart row
    expect(screen.queryByTestId('wisp-trust-suspended-none')).toBeNull();
    expect(screen.getByTestId('wisp-trust-suspended-incomplete')).toBeTruthy();
  });

  it('a paused list that failed to load offers a retry', async () => {
    route.pages = [() => json(500, { error: 'boom' })];
    render(<WispTrustSection window={30} />);
    expect(await screen.findByTestId('wisp-trust-suspended-error')).toHaveTextContent("Couldn't load the paused fixes.");
    route.pages = [() => json(200, { data: { items: [attempt(1)], next: null } })];
    fireEvent.click(screen.getByTestId('wisp-trust-suspended-retry'));
    await screen.findByTestId(`wisp-trust-attempt-${id(1)}`);
  });

  it('a page whose cursor cannot be followed is an error, never a silently finished list', async () => {
    route.pages = [() => json(200, { data: { items: [attempt(1)], next: { adverseAt: 'soon', intentId: id(1) } } })];
    render(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-suspended-error');
    expect(screen.queryByTestId(`wisp-trust-attempt-${id(1)}`)).toBeNull();
  });

  it('a later page that fails says so and keeps what is shown', async () => {
    route.pages = [
      () => json(200, { data: { items: [attempt(1)], next: { adverseAt: attempt(1).adverseAt, intentId: id(1) } } }),
      () => json(500, { error: 'boom' }),
    ];
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-suspended-more'));
    expect(await screen.findByTestId('wisp-trust-suspended-more-error')).toBeTruthy();
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toBeTruthy();
  });

  it('a later page withheld (the caller\'s sites changed) switches to the withheld state: no names, no acknowledge controls', async () => {
    route.pages = [
      () => json(200, { data: { items: [attempt(1)], next: { adverseAt: attempt(1).adverseAt, intentId: id(1) } } }),
      () => json(200, { data: { withheld: 'site_restricted' } }),
    ];
    await mount();
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toHaveTextContent('KIOSK-01');
    fireEvent.click(screen.getByTestId('wisp-trust-suspended-more'));
    expect(await screen.findByTestId('wisp-trust-withheld')).toBeTruthy();
    expect(screen.queryByTestId(`wisp-trust-attempt-${id(1)}`)).toBeNull();
    expect(screen.queryByTestId('wisp-trust-ack-0')).toBeNull();
    expect(screen.getByTestId('wisp-trust-section')).not.toHaveTextContent('KIOSK-01');
    expect(screen.queryByTestId('wisp-trust-suspended-more-error')).toBeNull();
  });

  it('nothing paused says so', async () => {
    route.report = () => json(200, { data: report({ operations: [{ opKey: RESTART, counts: counts(1), graduation: null, adverseCount: 0, promotion: null }] }) });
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

  describe('the ticks of one kind of fix', () => {
    const box = (n: number) => screen.getByTestId(`wisp-trust-attempt-select-${id(n)}`);
    const all = (group = 0) => screen.getByTestId(`wisp-trust-select-all-${group}`) as HTMLInputElement;
    const asked = () => {
      fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
      return [1, 2, 3, 4, 5].filter((n) => within(screen.getByTestId('wisp-trust-ack-dialog')).queryByTestId(`wisp-trust-ack-attempt-${id(n)}`));
    };
    const five = (change: (n: number) => Record<string, unknown> = () => ({})) => {
      route.pages = [() => json(200, { data: { items: [1, 2, 3, 4, 5].map((n) => attempt(n, change(n))), next: null } })];
    };

    it('asks about the ticked attempts, not one whose tick was taken away', async () => {
      five();
      await mount();
      fireEvent.click(box(2));
      expect(screen.getByTestId('wisp-trust-ack-0')).toHaveTextContent('4');
      expect(asked()).toEqual([1, 3, 4, 5]);
    });

    it('one box ticks all of it and shows the mixed state', async () => {
      five();
      await mount();
      expect(all()).toBeChecked();
      fireEvent.click(box(2));
      expect(all().indeterminate).toBe(true);
      fireEvent.click(all());
      expect(box(2)).toBeChecked();
      fireEvent.click(all());
      expect(screen.getByTestId('wisp-trust-ack-0')).toBeDisabled();
    });

    it('ticks a range with Shift', async () => {
      five();
      await mount();
      fireEvent.click(all());
      fireEvent.click(box(2));
      fireEvent.click(box(4), { shiftKey: true });
      expect(asked()).toEqual([2, 3, 4]);
    });

    it('leaves another kind of fix as it is', async () => {
      five((n) => (n > 3 ? { opKey: 'other_tool:run' } : {}));
      await mount();
      fireEvent.click(all(0));
      expect([1, 2, 3].map((n) => (box(n) as HTMLInputElement).checked)).toEqual([false, false, false]);
      expect([4, 5].map((n) => (box(n) as HTMLInputElement).checked)).toEqual([true, true]);
      expect(all(1)).toBeChecked();
    });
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

  it('W03b: an unconfirmed attempt is acknowledged from the list with kind unconfirmed, and the regenerated response is read', async () => {
    const ack = await import('@/lib/__fixtures__/wispTrust/acknowledge-200.json');
    route.pages = [() => json(200, { data: { items: [attempt(1, { kind: 'unconfirmed' })], next: null } })];
    route.ack = () => json(200, { data: { ...ack.default.body.data, acknowledged: [id(1)] } });
    await mount();
    await openAck();
    await fillAndConfirm();
    const shown = [{ intentId: id(1), kind: 'unconfirmed', adverseAt: attempt(1).adverseAt }];
    expect(mint.mintStepUpGrant.mock.calls[0][0].resource).toEqual({ orgId: ORG, opKey: RESTART, attempts: shown, reason: 'Checked the spooler logs' });
    expect(JSON.parse(String((posts()[0][1] as RequestInit).body))).toMatchObject({ attempts: shown, stepUpGrantId: 'grant-1' });
    expect(await screen.findByTestId('wisp-trust-ack-notice')).toBeInTheDocument();
  });

  it('acknowledging one kind of fix sends only its own attempts and key', async () => {
    route.pages = [() => json(200, { data: { items: [attempt(1), attempt(4, { opKey: OTHER })], next: null } })];
    await mount();
    await openAck(1);
    await fillAndConfirm();
    const shown = [{ intentId: id(4), kind: 'failed', adverseAt: attempt(4).adverseAt }];
    expect(mint.mintStepUpGrant.mock.calls[0][0].resource).toEqual({ orgId: ORG, opKey: OTHER, attempts: shown, reason: 'Checked the spooler logs' });
    expect(JSON.parse(String((posts()[0][1] as RequestInit).body))).toMatchObject({ opKey: OTHER, attempts: shown });
  });

  it('with a passkey, no code is asked for and the passkey proves it', async () => {
    tierMock.discoverReauthTier.mockResolvedValue('passkey');
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    await waitFor(() => expect(screen.getByTestId('wisp-trust-ack-dialog')).toHaveTextContent('passkey'));
    expect(screen.queryByTestId('wisp-trust-ack-code')).toBeNull();
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: 'ok' } });
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-ack-confirm')); });
    expect(mint.mintStepUpGrant.mock.calls[0][0].reauth).toEqual({ method: 'passkey' });
  });

  it('a code shorter than six digits cannot be sent', async () => {
    await mount();
    await openAck();
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByTestId('wisp-trust-ack-code'), { target: { value: '12345' } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
  });

  it('when the factor cannot be looked up, it says so and cannot be sent', async () => {
    tierMock.discoverReauthTier.mockRejectedValue(new Error('down'));
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('could not confirm it is you');
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
  });

  it.each([
    ['the step-up service is unavailable', () => new StepUpMintError('unavailable', 'x', 503)],
    ['the passkey prompt was cancelled', () => new DOMException('cancelled', 'NotAllowedError')],
  ])('when %s, it says Breeze could not confirm it is you, and sends nothing', async (_label, error) => {
    mint.mintStepUpGrant.mockRejectedValue(error());
    await mount();
    await openAck();
    await fillAndConfirm();
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('could not confirm it is you');
    expect(posts()).toHaveLength(0);
  });

  it('an acknowledgement the server answered but did not describe re-reads and says only that it was sent', async () => {
    await mount();
    route.ack = () => json(200, { data: { nope: true } });
    await openAck();
    await fillAndConfirm();
    await waitFor(() => expect(gets('/ai/agents/wisp-trust/suspensions')).toHaveLength(2));
    expect(await screen.findByTestId('wisp-trust-ack-notice')).toHaveTextContent('Sent.');
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('no success toast when the server acknowledged none of them', async () => {
    await mount();
    route.ack = () => json(200, { data: { acknowledged: [], alreadyAcknowledged: [id(1)], stillSuspended: false } });
    await openAck();
    await fillAndConfirm();
    await screen.findByTestId('wisp-trust-ack-notice');
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('a success toast when it acknowledged some', async () => {
    await mount();
    await openAck();
    await fillAndConfirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('switching organization closes an open acknowledgement and clears the last notice', async () => {
    const view = render(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-suspended');
    await openAck();
    await fillAndConfirm();
    await screen.findByTestId('wisp-trust-ack-notice');
    await openAck();
    org.currentOrgId = '22222222-2222-4222-8222-222222222222';
    view.rerender(<WispTrustSection window={30} />);
    await waitFor(() => expect(screen.queryByTestId('wisp-trust-ack-dialog')).toBeNull());
    expect(screen.queryByTestId('wisp-trust-ack-notice')).toBeNull();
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

  it('a reason over 500 characters (the server limit, after trimming) cannot be sent', async () => {
    await mount();
    await openAck();
    fireEvent.change(screen.getByTestId('wisp-trust-ack-code'), { target: { value: '123456' } });
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: `  ${'x'.repeat(501)}  ` } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: `  ${'x'.repeat(500)}  ` } });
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
    route.ack = () => json(stepUpRequiredFixture.status, stepUpRequiredFixture.body);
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

describe('WispTrustSection: who may acknowledge, and the factor', () => {
  it('an acknowledgement answered after the organization changed is ignored: no notice, no re-read, in the new organization', async () => {
    let answer: (r: Response) => void = () => {};
    const view = render(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-suspended');
    const pending = new Promise<Response>((resolve) => { answer = resolve; });
    route.ack = () => pending as unknown as Response;
    await openAck();
    await fillAndConfirm();
    const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
    org.currentOrgId = OTHER_ORG;
    view.rerender(<WispTrustSection window={30} />);
    await screen.findByTestId('wisp-trust-suspended');
    const readsBefore = gets(`/ai/agents/wisp-trust/suspensions?orgId=${OTHER_ORG}`).length;
    await act(async () => { answer(json(200, { data: { acknowledged: [id(1)], alreadyAcknowledged: [], stillSuspended: false } })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByTestId('wisp-trust-ack-notice')).toBeNull();
    expect(gets(`/ai/agents/wisp-trust/suspensions?orgId=${OTHER_ORG}`)).toHaveLength(readsBefore);
  });

  it('a viewer without ai_agents:write sees the paused fixes but no acknowledge control, and is told why', async () => {
    viewer.canWrite = false;
    await mount();
    expect(screen.getByTestId(`wisp-trust-attempt-${id(1)}`)).toHaveTextContent('KIOSK-01');
    expect(screen.queryByTestId('wisp-trust-ack-0')).toBeNull();
    expect(screen.queryByTestId(`wisp-trust-attempt-select-${id(1)}`)).toBeNull();
    expect(screen.getByTestId('wisp-trust-ack-unavailable')).toHaveTextContent('Only people who can manage AI agents');
    expect(tierMock.discoverReauthTier).not.toHaveBeenCalled();
  });

  it('a system-scope session sees no acknowledge control, and is told to use an organization or partner session', async () => {
    viewer.scope = 'system';
    await mount();
    expect(screen.queryByTestId('wisp-trust-ack-0')).toBeNull();
    expect(screen.getByTestId('wisp-trust-ack-unavailable')).toHaveTextContent('organization or partner session');
    expectPersonText(screen.getByTestId('wisp-trust-section'));
  });

  it('with two-factor authentication off on the server it says so, offers no retry, and cannot be sent', async () => {
    tierMock.discoverReauthTier.mockRejectedValue(new ReauthDiscoveryError(true));
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('needs two-factor authentication, which is not available on this server');
    expect(screen.queryByTestId('wisp-trust-ack-factor-retry')).toBeNull();
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
  });

  it('a factor lookup that failed can be tried again', async () => {
    tierMock.discoverReauthTier.mockRejectedValueOnce(new Error('down'));
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    await screen.findByTestId('wisp-trust-ack-error');
    fireEvent.click(screen.getByTestId('wisp-trust-ack-factor-retry'));
    expect(await screen.findByTestId('wisp-trust-ack-code')).toBeTruthy();
    expect(screen.queryByTestId('wisp-trust-ack-error')).toBeNull();
    expect(tierMock.discoverReauthTier).toHaveBeenCalledTimes(2);
  });

  it('a refused step-up with a passkey asks to confirm again, never for a code', async () => {
    tierMock.discoverReauthTier.mockResolvedValue('passkey');
    route.ack = () => json(stepUpRequiredFixture.status, stepUpRequiredFixture.body);
    await mount();
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    await waitFor(() => expect(screen.getByTestId('wisp-trust-ack-dialog')).toHaveTextContent('passkey'));
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: 'ok' } });
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-ack-confirm')); });
    const error = await screen.findByTestId('wisp-trust-ack-error');
    expect(error).toHaveTextContent('confirm it is you again');
    expect(error.textContent).not.toMatch(/code/i);
  });

  it('a 409 not_as_shown body from the real route is said in the dialog', async () => {
    route.ack = () => json(notAsShownFixture.status, notAsShownFixture.body);
    await mount();
    await openAck();
    await fillAndConfirm();
    expect(await screen.findByTestId('wisp-trust-ack-error')).toHaveTextContent('Something changed since you opened this list');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a reason is counted in characters (code points), as the server counts it: 251 emoji can be sent', async () => {
    await mount();
    await openAck();
    const reason = screen.getByTestId('wisp-trust-ack-reason');
    // The textarea never cuts a reason the server would accept.
    expect(Number(reason.getAttribute('maxLength'))).toBeGreaterThanOrEqual(1000);
    fireEvent.change(screen.getByTestId('wisp-trust-ack-code'), { target: { value: '123456' } });
    fireEvent.change(reason, { target: { value: '\u{1F600}'.repeat(251) } });
    expect(screen.getByTestId('wisp-trust-ack-reason-count')).toHaveTextContent('251 of 500');
    expect(screen.getByTestId('wisp-trust-ack-confirm')).not.toBeDisabled();
    fireEvent.change(reason, { target: { value: `  ${'\u{1F600}'.repeat(500)}  ` } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).not.toBeDisabled();
    fireEvent.change(reason, { target: { value: '\u{1F600}'.repeat(501) } });
    expect(screen.getByTestId('wisp-trust-ack-confirm')).toBeDisabled();
  });
});
