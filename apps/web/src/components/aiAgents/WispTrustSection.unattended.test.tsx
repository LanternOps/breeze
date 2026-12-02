// #12956 W03b (plan D12): the unattended block, the canary numbers and the
// "could not confirm" attempts in the Wisp trust section. The report bodies are
// the routes' real ones (fixtures); the canary body and the unconfirmed
// suspension are written against the contract (no route body exists yet).
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import reportFixture from '@/lib/__fixtures__/wispTrust/report.json';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const org = vi.hoisted(() => ({ currentOrgId: null as string | null }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (sel: (s: unknown) => unknown) => sel({ currentOrgId: org.currentOrgId }) }));
const tierMock = vi.hoisted(() => ({ discoverReauthTier: vi.fn() }));
vi.mock('@/lib/reauthTier', async (importOriginal) => ({ ...(await importOriginal<object>()), discoverReauthTier: tierMock.discoverReauthTier }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: null, partnerId: null } }),
}));

const { fetchWithAuth } = await import('../../stores/auth');
const { default: WispTrustSection } = await import('./WispTrustSection');
const fetchMock = vi.mocked(fetchWithAuth);

const ORG = '11111111-1111-4111-8111-111111111111';
const GRANT = '22222222-2222-4222-8222-222222222222';
const INTENT = '33333333-3333-4333-8333-333333333333';
const RESTART = 'manage_services:restart';

type Body = { data: Record<string, unknown> };
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;

const acting = (extra: Record<string, unknown> = {}) => ({
  available: true, policyOptIn: true, promotionValid: true, blocked: false, grantId: GRANT, grantLevel: 'act_within_policy', limitedBy: null, ...extra,
});
const reportWith = (patch: Record<string, unknown> | null, counts: Record<string, number> = {}): Body => {
  const body = clone(reportFixture.body) as Body;
  const ops = body.data.operations as Array<Record<string, unknown>>;
  if (patch) ops[0]!.promotion = { ...(ops[0]!.promotion as Record<string, unknown>), ...patch };
  ops[0]!.counts = { ...(ops[0]!.counts as Record<string, number>), ...counts };
  return body;
};
const num = (value: number | null, extra: Record<string, unknown> = {}) => ({
  value, denominator: null, missing: 0, unavailable: value === null ? 'not_persisted' : null, label: null, ...extra,
});
const canaryBody = (patch: Record<string, unknown> = {}) => ({
  data: {
    orgId: ORG, opKey: RESTART, grantId: GRANT, from: '2026-11-02T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z', asOf: '2026-12-02T00:00:00.000Z',
    cohort: 12,
    provenHolds: { ...num(7), bar: 20 },
    authorized: num(12), claimed: num(11), deviceResult: num(10), provenHold: num(7), socketAccepted: num(11), notSent: num(1),
    couldNotConfirm: num(1), withdrawn: num(2), deviceTimeouts: num(0), handedToPerson: num(4), lateFailureRevocations: num(0),
    proposedAnyway: num(3), exposureUsed: num(null), auditComplete: num(12, { denominator: 12 }),
    withdrawnByReason: { kill: 2 }, handedToPersonByReason: {},
    askSample: { sampled: num(4), approved: 3, declined: 1, expired: 0, pending: 0, noApprover: 0, notSampled: 0 },
    suspensions: { items: [], breaches: 0 },
    ...patch,
  },
});

let route: { report: () => Response; canary: () => Response; suspensions: () => Response };
beforeEach(() => {
  vi.clearAllMocks();
  tierMock.discoverReauthTier.mockResolvedValue('totp');
  org.currentOrgId = ORG;
  route = {
    report: () => json(200, reportWith({ acting: acting() })),
    canary: () => json(200, canaryBody()),
    suspensions: () => json(200, { data: { items: [], next: null } }),
  };
  fetchMock.mockImplementation(async (url) => {
    const u = String(url);
    if (u.startsWith('/ai/agents/wisp-trust/canary')) return route.canary();
    if (u.startsWith('/ai/agents/wisp-trust/suspensions')) return route.suspensions();
    if (u.startsWith('/ai/agents/wisp-trust?')) return route.report();
    throw new Error(`unexpected ${u}`);
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const mount = async () => {
  render(<WispTrustSection window={30} />);
  return screen.findByTestId('wisp-trust-unattended');
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/;
const expectPersonText = (el: HTMLElement) => {
  const text = el.textContent ?? '';
  expect(text).not.toMatch(/aiAgentsPage\./);
  expect(text).not.toContain(RESTART);
  expect(text).not.toMatch(UUID);
  expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
};

describe('WispTrustSection: the unattended block (W03b)', () => {
  it('on: says Wisp can restart a stopped service on its own, with no list of what is missing', async () => {
    const block = await mount();
    expect(screen.getByTestId('wisp-trust-acting-line')).toHaveTextContent('Wisp can restart a stopped service here on its own, under your policy.');
    expect(screen.queryByTestId('wisp-trust-acting-reasons')).toBeNull();
    expectPersonText(block);
  });

  it('off: says each thing still missing, in words', async () => {
    route.report = () => json(200, reportWith({ acting: acting({ policyOptIn: false, promotionValid: false, grantLevel: 'ask' }) }));
    await mount();
    expect(screen.getByTestId('wisp-trust-acting-line')).toHaveTextContent('Wisp is not acting on its own here yet.');
    const reasons = screen.getByTestId('wisp-trust-acting-reasons');
    expect(reasons).toHaveTextContent('Your AI agent policy has not allowed it.');
    expect(reasons).toHaveTextContent('This kind of restart is not promoted.');
    expect(reasons).toHaveTextContent('The Wisp level is lower than acting within policy.');
    expectPersonText(reasons);
  });

  it('blocked: says it is paused until someone reviews an earlier attempt', async () => {
    route.report = () => json(200, reportWith({ acting: acting({ blocked: true }) }));
    await mount();
    expect(screen.getByTestId('wisp-trust-acting-line')).toHaveTextContent('paused from acting on its own here until someone reviews an earlier attempt');
  });

  it('an older API that sends no acting line reads as "not available", never as on', async () => {
    route.report = () => json(200, reportWith({}));
    await mount();
    expect(screen.getByTestId('wisp-trust-acting-line')).toHaveTextContent('Acting on its own is not available here.');
    expect(screen.getByTestId('wisp-trust-acting-line')).toHaveAttribute('data-available', 'false');
  });

  it('shows the policy, withdrawn, not-delivered and indeterminate counts', async () => {
    route.report = () => json(200, reportWith({ acting: acting() }, { acceptedByPolicy: 5, notRunWithdrawn: 2, notRunNotDelivered: 3, indeterminate: 1 }));
    await mount();
    expect(screen.getByTestId('wisp-trust-unattended-count-acceptedByPolicy')).toHaveTextContent('5');
    expect(screen.getByTestId('wisp-trust-unattended-count-notRunWithdrawn')).toHaveTextContent(/Withdrawn by Wisp before sending\s*2/);
    expect(screen.getByTestId('wisp-trust-unattended-count-notRunNotDelivered')).toHaveTextContent(/could not be reached\s*3/);
    expect(screen.getByTestId('wisp-trust-unattended-count-indeterminate')).toHaveTextContent('1');
  });
});

describe('WispTrustSection: the canary numbers (W03b)', () => {
  it('shows each number, and a number that cannot be measured as "not available" with its reason, never 0 or blank', async () => {
    await mount();
    const canary = await screen.findByTestId('wisp-trust-canary');
    expect(within(canary).getByTestId('wisp-trust-canary-authorized')).toHaveTextContent(/Authorised by policy\s*12/);
    expect(within(canary).getByTestId('wisp-trust-canary-provenHolds')).toHaveTextContent('against the bar of 20');
    const unavailable = within(canary).getByTestId('wisp-trust-canary-exposureUsed');
    expect(unavailable).toHaveAttribute('data-available', 'false');
    expect(unavailable).toHaveTextContent('not available');
    expect(unavailable).toHaveTextContent('not recorded');
    expect(unavailable.querySelector('dd')?.textContent).not.toMatch(/^0/);
    expect(within(canary).getByTestId('wisp-trust-canary-auditComplete')).toHaveTextContent('12 of 12');
    expectPersonText(canary);
  });

  it('a real zero is shown as 0, apart from not available', async () => {
    await mount();
    const canary = await screen.findByTestId('wisp-trust-canary');
    const zero = within(canary).getByTestId('wisp-trust-canary-deviceTimeouts');
    expect(zero).toHaveAttribute('data-available', 'true');
    expect(zero.querySelector('dd')).toHaveTextContent(/^0$/);
  });

  it('a caveat on a number is said in words', async () => {
    route.canary = () => json(200, canaryBody({ socketAccepted: num(11, { label: 'claim_not_write' }) }));
    await mount();
    expect(await screen.findByTestId('wisp-trust-canary-socketAccepted')).toHaveTextContent('counted when claimed, not when written');
  });

  it('a site-restricted reader sees the withheld sentence, not numbers', async () => {
    route.canary = () => json(200, { data: { withheld: 'site_restricted' } });
    await mount();
    expect(await screen.findByTestId('wisp-trust-canary-withheld')).toBeInTheDocument();
    expect(screen.queryByTestId('wisp-trust-canary')).toBeNull();
  });

  it('an older API without the route (404) reads as not available, and the rest of the block still renders', async () => {
    route.canary = () => json(404, { error: 'Not found' });
    await mount();
    expect(await screen.findByTestId('wisp-trust-canary-unavailable')).toHaveTextContent('not available');
    expect(screen.getByTestId('wisp-trust-acting-line')).toBeInTheDocument();
  });

  it('a malformed canary body reads as not available, never as zeros', async () => {
    route.canary = () => json(200, canaryBody({ authorized: { value: 'lots' } }));
    await mount();
    expect(await screen.findByTestId('wisp-trust-canary-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('wisp-trust-canary')).toBeNull();
  });
});

describe('WispTrustSection: an attempt that could not be confirmed (W03b)', () => {
  const suspension = (extra: Record<string, unknown> = {}) => ({
    data: {
      items: [{ intentId: INTENT, opKey: RESTART, kind: 'unconfirmed', adverseAt: new Date().toISOString(), deviceName: 'KIOSK-01', lateResult: null, ...extra }],
      next: null,
    },
  });

  it('says it could not confirm whether it ran, on the device, and offers it for acknowledgement like a failure', async () => {
    route.suspensions = () => json(200, suspension());
    render(<WispTrustSection window={30} />);
    const item = await screen.findByTestId(`wisp-trust-attempt-${INTENT}`);
    expect(item).toHaveAttribute('data-kind', 'unconfirmed');
    expect(item).toHaveTextContent('Could not confirm whether it ran, on KIOSK-01');
    expect(item).not.toHaveTextContent(/failed|since reported/i);
    expect(screen.getByTestId(`wisp-trust-attempt-select-${INTENT}`)).toBeInTheDocument();
    expectPersonText(item);
  });

  it.each([
    ['completed', 'The device has since reported that it ran.'],
    ['failed', 'The device has since reported that it failed.'],
  ])('shows a late device result (%s) next to it', async (lateResult, sentence) => {
    route.suspensions = () => json(200, suspension({ lateResult }));
    render(<WispTrustSection window={30} />);
    expect(await screen.findByTestId(`wisp-trust-attempt-${INTENT}`)).toHaveTextContent(sentence);
  });

  it('acknowledging it opens the same dialog, with the attempt kind sent as the server gave it', async () => {
    route.suspensions = () => json(200, suspension());
    render(<WispTrustSection window={30} />);
    // Every paused attempt starts ticked.
    await screen.findByTestId(`wisp-trust-attempt-select-${INTENT}`);
    fireEvent.click(screen.getByTestId('wisp-trust-ack-0'));
    await screen.findByTestId('wisp-trust-ack-code');
    const dialog = screen.getByTestId('wisp-trust-ack-dialog');
    expect(within(dialog).getByTestId(`wisp-trust-ack-attempt-${INTENT}`)).toHaveTextContent('Could not confirm whether it ran, on KIOSK-01');
  });
});
