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

import { confirmLeave } from '@/lib/unsavedWork';
import DeployKeyIssueDialog from './DeployKeyIssueDialog';

const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY = '66666666-6666-4666-8666-666666666666';
const GRANT = '99999999-9999-4999-8999-999999999999';
const PLAINTEXT = `bdk_${'ab'.repeat(32)}`;
const LIMITS = { maxTtlDays: 365, maxUsage: 1000, maxParked: 20, maxActivePerImage: 2, maxActivePerPartner: 50 };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const oldKey = {
  id: KEY,
  name: 'Front desk',
  imageLabel: 'win11-2026q4',
  status: 'active' as const,
  createdAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2027-11-01T00:00:00.000Z',
  expired: false,
  maxUsage: 300,
  usageCount: 12,
  maxParked: 15,
  parkedCount: 3,
  revokedAt: null,
  rotatedFromId: null,
  lastUsedAt: null,
  lastUsedIp: null,
  sourceCidrs: ['203.0.113.0/24'],
};

const bodies = () => fetchMock.mock.calls.map(([path, init]) => ({ path, body: JSON.parse(String((init as RequestInit).body)) }));

function renderDialog(props: Partial<Parameters<typeof DeployKeyIssueDialog>[0]> = {}) {
  const onIssued = vi.fn();
  const onClose = vi.fn();
  render(
    <DeployKeyIssueDialog open partnerId={PARTNER} limits={LIMITS} onClose={onClose} onIssued={onIssued} {...props} />,
  );
  return { onIssued, onClose };
}

async function fillMint(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByTestId('deploy-key-issue-name'), 'Front desk');
  await user.type(screen.getByTestId('deploy-key-issue-image-label'), '  win11-2026q4 ');
  await user.clear(screen.getByTestId('deploy-key-issue-lifetime'));
  await user.type(screen.getByTestId('deploy-key-issue-lifetime'), '90');
  await user.type(screen.getByTestId('deploy-key-issue-source-cidrs'), '10.0.0.0/8{enter}192.168.1.0/24');
}

beforeEach(() => {
  fetchMock.mockReset();
  mintMock.mockReset();
  toastMock.mockReset();
  tierMock.mockReset();
});

describe('DeployKeyIssueDialog — mint', () => {
  it('with two-factor authentication off, creates the key on the first submit and shows it once with the enroll command', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json(201, { deployKey: { id: KEY }, key: PLAINTEXT, notice: 'once' }));
    const { onIssued } = renderDialog();
    await fillMint(user);
    await user.click(screen.getByTestId('deploy-key-issue-submit'));

    expect(await screen.findByTestId('deploy-key-reveal-value')).toHaveProperty('textContent', PLAINTEXT);
    expect(screen.getByTestId('deploy-key-reveal-command').textContent).toBe(`breeze-agent enroll ${PLAINTEXT}`);
    expect(screen.getByTestId('deploy-key-reveal-warning').textContent).toMatch(/only time/);
    expect(onIssued).toHaveBeenCalledTimes(1);
    expect(bodies()).toEqual([{
      path: '/pre-assignment/deploy-keys',
      body: {
        name: 'Front desk',
        imageLabel: 'win11-2026q4',
        expiresInDays: 90,
        maxUsage: 100,
        maxParked: 10,
        sourceCidrs: ['10.0.0.0/8', '192.168.1.0/24'],
      },
    }]);
    expect(mintMock).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('deploy-key-reveal-copy'));
    // userEvent.setup() installs its own clipboard stub.
    expect(await navigator.clipboard.readText()).toBe(PLAINTEXT);
    expect(screen.getByTestId('deploy-key-reveal-copy').textContent).toBe('Copied');
  });

  it('keeps showing the key when the list reloads and hands the dialog new props (found in the browser)', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json(201, { deployKey: { id: KEY }, key: PLAINTEXT }));
    const onIssued = vi.fn();
    const { rerender } = render(
      <DeployKeyIssueDialog open partnerId={PARTNER} limits={LIMITS} onClose={vi.fn()} onIssued={onIssued} />,
    );
    await fillMint(user);
    await user.click(screen.getByTestId('deploy-key-issue-submit'));
    await screen.findByTestId('deploy-key-reveal-value');
    // What DeployKeysPanel does on onIssued: reload, then render with new objects.
    rerender(
      <DeployKeyIssueDialog open partnerId={PARTNER} limits={{ ...LIMITS }} rotateFrom={null} onClose={vi.fn()} onIssued={onIssued} />,
    );
    expect(screen.getByTestId('deploy-key-reveal-value').textContent).toBe(PLAINTEXT);
  });

  it('asks for the second factor and mints a grant bound to exactly the label and limits it then sends', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(json(201, { deployKey: { id: KEY }, key: PLAINTEXT }));
    tierMock.mockResolvedValue('totp');
    mintMock.mockResolvedValue(GRANT);
    renderDialog();
    await fillMint(user);
    await user.click(screen.getByTestId('deploy-key-issue-submit'));

    await user.type(await screen.findByTestId('deploy-key-issue-stepup-code'), '654321');
    await user.click(screen.getByTestId('deploy-key-issue-stepup-confirm'));
    await screen.findByTestId('deploy-key-reveal-value');

    const bound = {
      partnerId: PARTNER,
      imageLabel: 'win11-2026q4',
      expiresInDays: 90,
      maxUsage: 100,
      maxParked: 10,
      sourceCidrs: ['10.0.0.0/8', '192.168.1.0/24'],
    };
    expect(mintMock).toHaveBeenCalledWith({ operation: 'deploy_key_mint', resource: bound, reauth: { method: 'totp', code: '654321' } });
    const [first, second] = bodies();
    expect(first!.body).not.toHaveProperty('stepUpGrant');
    const { partnerId: _partnerId, ...sent } = bound;
    expect(second!.body).toEqual({ name: 'Front desk', ...sent, stepUpGrant: GRANT });
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('shows why a key cannot be issued (DEPLOY_KEY_NOT_ELIGIBLE with its reason) and stays on the form', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json(409, {
      error: 'Deploy keys need a payment method on file',
      code: 'DEPLOY_KEY_NOT_ELIGIBLE',
      reason: 'payment_method_missing',
    }));
    const { onIssued } = renderDialog();
    await fillMint(user);
    await user.click(screen.getByTestId('deploy-key-issue-submit'));
    expect((await screen.findByTestId('deploy-key-issue-error')).textContent).toMatch(/payment method on file/);
    expect(screen.queryByTestId('deploy-key-reveal')).toBeNull();
    expect(onIssued).not.toHaveBeenCalled();
  });

  it.each([
    ['ACTIVE_KEY_LIMIT_REACHED', /two active keys/],
    ['PARTNER_ACTIVE_KEY_LIMIT_REACHED', /limit of active deploy keys/],
  ])('explains %s', async (code, text) => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json(409, { error: 'refused', code }));
    renderDialog();
    await fillMint(user);
    await user.click(screen.getByTestId('deploy-key-issue-submit'));
    expect((await screen.findByTestId('deploy-key-issue-error')).textContent).toMatch(text);
  });

  it('keeps submit disabled until the form is within the limits', async () => {
    const user = userEvent.setup();
    renderDialog();
    const submit = screen.getByTestId('deploy-key-issue-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await fillMint(user);
    expect(submit.disabled).toBe(false);
    await user.clear(screen.getByTestId('deploy-key-issue-max-parked'));
    await user.type(screen.getByTestId('deploy-key-issue-max-parked'), '21');
    expect(submit.disabled).toBe(true);
  });
});

describe('DeployKeyIssueDialog — rotate', () => {
  it('keeps the image label, starts from the old key\'s limits and binds every limit explicitly', async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(json(201, { deployKey: { id: 'new' }, rotatedFrom: { id: KEY }, key: PLAINTEXT }));
    tierMock.mockResolvedValue('passkey');
    mintMock.mockResolvedValue(GRANT);
    renderDialog({ rotateFrom: oldKey });

    expect(screen.queryByTestId('deploy-key-issue-image-label')).toBeNull();
    expect(screen.getByTestId('deploy-key-issue-image-label-fixed').textContent).toContain('win11-2026q4');
    expect((screen.getByTestId('deploy-key-issue-name') as HTMLInputElement).value).toBe('Front desk');
    expect((screen.getByTestId('deploy-key-issue-max-usage') as HTMLInputElement).value).toBe('300');
    expect((screen.getByTestId('deploy-key-issue-max-parked') as HTMLInputElement).value).toBe('15');
    expect((screen.getByTestId('deploy-key-issue-source-cidrs') as HTMLTextAreaElement).value).toBe('203.0.113.0/24');

    await user.click(screen.getByTestId('deploy-key-issue-submit'));
    await user.click(await screen.findByTestId('deploy-key-issue-stepup-confirm'));
    await screen.findByTestId('deploy-key-reveal-value');

    expect(mintMock).toHaveBeenCalledWith({
      operation: 'deploy_key_rotate',
      resource: { partnerId: PARTNER, deployKeyId: KEY, expiresInDays: 180, maxUsage: 300, maxParked: 15, sourceCidrs: ['203.0.113.0/24'] },
      reauth: { method: 'passkey' },
    });
    expect(bodies()[1]).toEqual({
      path: `/pre-assignment/deploy-keys/${KEY}/rotate`,
      body: { name: 'Front desk', expiresInDays: 180, maxUsage: 300, maxParked: 15, sourceCidrs: ['203.0.113.0/24'], stepUpGrant: GRANT },
    });
  });

  it('cancelling the step-up leaves the form and issues nothing', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }));
    tierMock.mockResolvedValue('totp');
    const { onIssued } = renderDialog({ rotateFrom: oldKey });
    await user.click(screen.getByTestId('deploy-key-issue-submit'));
    await user.click(await screen.findByTestId('deploy-key-issue-stepup-cancel'));
    await waitFor(() => expect(screen.queryByTestId('deploy-key-issue-stepup')).toBeNull());
    expect((screen.getByTestId('deploy-key-issue-submit') as HTMLButtonElement).disabled).toBe(false);
    expect(mintMock).not.toHaveBeenCalled();
    expect(onIssued).not.toHaveBeenCalled();
  });
});

it('stays open on Escape while its request is under way', async () => {
  const user = userEvent.setup();
  fetchMock.mockReset();
  fetchMock.mockReturnValue(new Promise(() => {}));
  const { onClose } = renderDialog();
  await fillMint(user);
  await user.click(screen.getByTestId('deploy-key-issue-submit'));
  expect(screen.getByTestId('deploy-key-issue-cancel')).toBeDisabled();
  await user.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
});

describe('what was typed for the key', () => {
  it('is asked about once before Escape or Cancel drops it, and holds the page', async () => {
    const user = userEvent.setup();
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { onClose } = renderDialog();
    await user.type(screen.getByTestId('deploy-key-issue-name'), 'Front desk');
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
    leave.mockRestore();
  });

  it('is nothing in a rotation that opened with the values of the old key, until one is changed', async () => {
    const user = userEvent.setup();
    const { onClose } = renderDialog({ rotateFrom: oldKey });
    await user.click(screen.getByTestId('deploy-key-issue-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.clear(screen.getByTestId('deploy-key-issue-max-usage'));
    await user.type(screen.getByTestId('deploy-key-issue-max-usage'), '300');
    await user.click(screen.getByTestId('deploy-key-issue-cancel'));
    expect(onClose).toHaveBeenCalledTimes(2);
    await user.type(screen.getByTestId('deploy-key-issue-source-cidrs'), '1');
    await user.click(screen.getByTestId('deploy-key-issue-cancel'));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
  });

  it('is saved once the key is shown: Done closes, and a link goes', async () => {
    const user = userEvent.setup();
    fetchMock.mockReset().mockResolvedValue(json(201, { key: PLAINTEXT }));
    const { onClose } = renderDialog();
    await fillMint(user);
    await user.click(screen.getByTestId('deploy-key-issue-submit'));
    await screen.findByTestId('deploy-key-reveal');
    expect(confirmLeave()).toBe(true);
    await user.click(screen.getByTestId('deploy-key-reveal-done'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('stays while the key is being issued after the second factor: nobody would see it', async () => {
  const user = userEvent.setup();
  fetchMock.mockReset()
    .mockResolvedValueOnce(json(403, { error: 'Step-up required', code: 'STEP_UP_REQUIRED' }))
    .mockReturnValueOnce(new Promise(() => {}));
  tierMock.mockResolvedValue('totp');
  mintMock.mockResolvedValue(GRANT);
  const { onClose } = renderDialog({ rotateFrom: oldKey });
  await user.click(screen.getByTestId('deploy-key-issue-submit'));
  await user.type(await screen.findByTestId('deploy-key-issue-stepup-code'), '654321');
  await user.click(screen.getByTestId('deploy-key-issue-stepup-confirm'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  await user.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
});
