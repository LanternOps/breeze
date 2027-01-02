import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { fetchMock, mintMock, toastMock, tierMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  mintMock: vi.fn(),
  toastMock: vi.fn(),
  tierMock: vi.fn(),
}));

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: fetchMock }));
vi.mock('../../../lib/mfaStepUp', () => ({
  mintStepUpGrant: mintMock,
  StepUpMintError: class StepUpMintError extends Error {},
}));
vi.mock('../../../lib/reauthTier', () => ({
  discoverReauthTier: tierMock,
  ReauthDiscoveryError: class ReauthDiscoveryError extends Error {
    constructor(readonly twoFactorUnavailable: boolean) { super('discovery'); }
  },
}));
vi.mock('../../shared/Toast', () => ({ showToast: toastMock }));

import TechnicianTriageSwitch from './TechnicianTriageSwitch';

// #8318 §9.1 (wave H): the technician-triage switch beside the deploy-key switch.

const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT = '99999999-9999-4999-8999-999999999999';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function routeFetch(handlers: Record<string, (init?: RequestInit) => Response>) {
  fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const handler = handlers[`${method} ${path}`];
    if (!handler) throw new Error(`unexpected ${method} ${path}`);
    return handler(init);
  });
}

const posts = (path: string) => fetchMock.mock.calls
  .filter(([p, init]) => p === path && (init as RequestInit | undefined)?.method === 'POST')
  .map(([, init]) => JSON.parse(String((init as RequestInit).body ?? '{}')));

const accessBody = (technicianAccess: boolean) => ({ fullAdmin: true, technicianAccess, canTriage: true });

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
});

describe('TechnicianTriageSwitch', () => {
  it('shows the state and says what turning it on exposes', async () => {
    routeFetch({ 'GET /pre-assignment/access': () => json(200, accessBody(false)) });
    render(<TechnicianTriageSwitch partnerId={null} resolvedPartnerId={PARTNER} />);
    expect((await screen.findByTestId('technician-triage-state')).textContent).toContain('Off');
    expect(screen.getByTestId('technician-triage-exposure').textContent).toMatch(/hostname and serial number/);
    // #14488 review: what a technician's role needs for the switch to help.
    expect(screen.getByTestId('technician-triage-role-needed').textContent).toMatch(/devices:write.*devices:delete.*Partner Technician/);
    expect(screen.getByTestId('technician-triage-on')).toBeTruthy();
  });

  it('turning it on asks for the second factor and retries with a grant bound to the partner', async () => {
    const user = userEvent.setup();
    let on = false;
    routeFetch({
      'GET /pre-assignment/access': () => json(200, accessBody(on)),
      'POST /pre-assignment/technician-access': (init) => {
        if (!JSON.parse(String(init?.body)).stepUpGrant) return json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' });
        on = true;
        return json(200, { enabled: true, previous: false });
      },
    });
    tierMock.mockResolvedValue('totp');
    mintMock.mockResolvedValue(GRANT);
    render(<TechnicianTriageSwitch partnerId={null} resolvedPartnerId={PARTNER} />);
    await user.click(await screen.findByTestId('technician-triage-on'));
    const code = await screen.findByTestId('technician-triage-switch-stepup-code');
    // The prompt says why this switch needs a factor, not the deploy-key switch's reason.
    expect(screen.getByTestId('technician-triage-switch-stepup-intro').textContent).toContain('technicians limited to selected organizations');
    await user.type(code, '123456');
    await user.click(screen.getByTestId('technician-triage-switch-stepup-confirm'));
    await waitFor(() => expect(screen.getByTestId('technician-triage-state').textContent).toContain('On'));
    expect(mintMock).toHaveBeenCalledWith({
      operation: 'holding_area_technician_access_enable',
      resource: { partnerId: PARTNER, enabled: true },
      reauth: { method: 'totp', code: '123456' },
    });
    expect(posts('/pre-assignment/technician-access')).toEqual([{ enabled: true }, { enabled: true, stepUpGrant: GRANT }]);
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('confirms the code with Enter once it is complete, and calls a wrong code a wrong code', async () => {
    const user = userEvent.setup();
    routeFetch({
      'GET /pre-assignment/access': () => json(200, accessBody(false)),
      'POST /pre-assignment/technician-access': () => json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }),
    });
    tierMock.mockResolvedValue('totp');
    mintMock.mockRejectedValue(Object.assign(new Error('Invalid credentials'), { responseCode: 'mfa_proof_invalid' }));
    render(<TechnicianTriageSwitch partnerId={null} resolvedPartnerId={PARTNER} />);
    await user.click(await screen.findByTestId('technician-triage-on'));
    const code = await screen.findByTestId('technician-triage-switch-stepup-code');
    await user.type(code, '12345{Enter}');
    expect(mintMock).not.toHaveBeenCalled();
    await user.type(code, '6{Enter}');
    expect(mintMock).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/This code is wrong\./)).toBeInTheDocument();
    expect(screen.queryByText('Invalid credentials')).toBeNull();
  });

  it('turning it off takes effect at once, with no step-up', async () => {
    const user = userEvent.setup();
    let on = true;
    routeFetch({
      'GET /pre-assignment/access': () => json(200, accessBody(on)),
      'POST /pre-assignment/technician-access': () => { on = false; return json(200, { enabled: false, previous: true }); },
    });
    render(<TechnicianTriageSwitch partnerId={null} resolvedPartnerId={PARTNER} />);
    await user.click(await screen.findByTestId('technician-triage-off'));
    await waitFor(() => expect(screen.getByTestId('technician-triage-state').textContent).toContain('Off'));
    expect(posts('/pre-assignment/technician-access')).toEqual([{ enabled: false }]);
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('a system-scope caller names the partner on the read and the write', async () => {
    const user = userEvent.setup();
    const Q = `?partnerId=${PARTNER}`;
    routeFetch({
      [`GET /pre-assignment/access${Q}`]: () => json(200, accessBody(true)),
      [`POST /pre-assignment/technician-access${Q}`]: () => json(200, { enabled: false, previous: true }),
    });
    render(<TechnicianTriageSwitch partnerId={PARTNER} resolvedPartnerId={PARTNER} />);
    await user.click(await screen.findByTestId('technician-triage-off'));
    await waitFor(() => expect(posts(`/pre-assignment/technician-access${Q}`)).toEqual([{ enabled: false }]));
  });

  it('a failed read offers a retry instead of a switch', async () => {
    const user = userEvent.setup();
    let fail = true;
    routeFetch({ 'GET /pre-assignment/access': () => (fail ? json(500, {}) : json(200, accessBody(false))) });
    render(<TechnicianTriageSwitch partnerId={null} resolvedPartnerId={PARTNER} />);
    expect(await screen.findByTestId('technician-triage-load-error')).toBeTruthy();
    expect(screen.queryByTestId('technician-triage-on')).toBeNull();
    fail = false;
    await user.click(screen.getByTestId('technician-triage-retry'));
    expect(await screen.findByTestId('technician-triage-on')).toBeTruthy();
  });
});
