import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { mintStepUpGrant, sendStepUpSmsCode, StepUpMintError } from '@/lib/mfaStepUp';
import { fetchWithAuth, handleSessionExpired } from '@/stores/auth';
import MoveUserToOrgDialog, { type MoveUserToOrgDialogProps } from './MoveUserToOrgDialog';

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  apiGetMfaEnrollmentOptions: async () => ({ success: true, options: mfaOptions }),
  handleSessionExpired: vi.fn(),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
vi.mock('@/lib/mfaStepUp', async (orig) => ({
  ...(await orig<typeof import('@/lib/mfaStepUp')>()),
  mintStepUpGrant: vi.fn(),
  sendStepUpSmsCode: vi.fn(),
}));
const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

const PAT = { id: 'u-pat', name: 'Pat Example', email: 'pat@example.com', status: 'active' as const };
const ORGS = [
  { id: 'org-1', name: 'Acme Dental', status: 'active' },
  { id: 'org-2', name: 'Brightside Law', status: 'trial' },
  { id: 'org-3', name: 'Closed Shop', status: 'suspended' },
];
const ROLES = [
  { id: 'role-admin', name: 'Org Admin', scope: 'organization' },
  { id: 'role-viewer', name: 'Org Viewer', scope: 'organization' },
  { id: 'role-partner', name: 'Partner Admin', scope: 'partner' },
];
const SITES = [{ id: 'site-a', name: 'Head office' }, { id: 'site-b', name: 'Warehouse' }];
const KEYS = [
  { id: 'k-1', name: 'Reporting', keyPrefix: 'brz_aaaa', orgName: 'Acme Dental', createdBy: PAT.id, principalType: 'human' },
  { id: 'k-2', name: 'Somebody else', keyPrefix: 'brz_bbbb', orgName: 'Acme Dental', createdBy: 'u-other', principalType: 'human' },
  { id: 'k-3', name: 'Nightly export', keyPrefix: 'brz_cccc', orgName: 'Brightside Law', createdBy: PAT.id, principalType: 'service' },
];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const page = (data: unknown[]) => json({ data, pagination: { page: 1, limit: 100, total: data.length } });
const stepUpRequired = () => json({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' }, 403);
const mint = vi.mocked(mintStepUpGrant);
const sendSms = vi.mocked(sendStepUpSmsCode);

let answers: (() => Response | Promise<Response>)[];
let reads: Record<string, () => Response>;
let me: Record<string, unknown>;
let passkeys: unknown[];
let mfaOptions: { allowedMethods: Record<'totp' | 'sms' | 'passkey', boolean>; phoneConfigured: boolean };

const moves = () => vi.mocked(fetchWithAuth).mock.calls.filter(([, init]) => init?.method === 'POST');
const sent = (n: number) => JSON.parse(String(moves()[n]![1]!.body));

beforeEach(() => {
  answers = [];
  me = { mfaMethod: 'totp', totpEnrolled: true };
  passkeys = [];
  mfaOptions = { allowedMethods: { totp: true, sms: true, passkey: true }, phoneConfigured: true };
  granted.clear();
  for (const grant of ['users:invite', 'users:delete', 'sites:read', 'organizations:read']) granted.add(grant);
  reads = {
    '/orgs/organizations': () => page(ORGS),
    '/roles': () => json({ data: ROLES }),
    '/orgs/sites': () => page(SITES),
    '/sso/providers': () => json({ data: [] }),
    '/api-keys': () => page(KEYS),
    '/users/me': () => json(me),
    '/auth/passkeys': () => json({ passkeys }),
  };
  showToast.mockReset();
  vi.mocked(handleSessionExpired).mockReset();
  mint.mockReset();
  mint.mockResolvedValue('grant-1');
  sendSms.mockReset();
  sendSms.mockResolvedValue(undefined);
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (path, init) => {
    if (init?.method === 'POST') {
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected write ${path}`);
      return answer();
    }
    const read = reads[String(path).split('?')[0]!];
    if (!read) throw new Error(`unexpected read ${path}`);
    return read();
  });
});

function show(props: Partial<MoveUserToOrgDialogProps> = {}) {
  const callbacks = { onClose: vi.fn(), onMoved: vi.fn(), onListStale: vi.fn() };
  return { ...callbacks, ...render(<MoveUserToOrgDialog user={PAT} {...callbacks} {...props} />) };
}
const chooseOrg = async (id = 'org-1') => {
  await screen.findByRole('option', { name: 'Acme Dental' });
  await userEvent.selectOptions(screen.getByTestId('move-user-org'), id);
};
const chooseRole = async (id = 'role-admin') => {
  await screen.findByRole('option', { name: 'Org Admin' });
  await userEvent.selectOptions(screen.getByTestId('move-user-role'), id);
};
const chooseSite = async (id: string) => {
  await userEvent.selectOptions(await screen.findByTestId('move-user-site-access'), 'selected');
  await userEvent.click(screen.getByTestId('move-user-site-search'));
  await userEvent.click(await screen.findByTestId(`move-user-site-option-${id}`));
};
const submit = () => userEvent.click(screen.getByTestId('move-user-submit'));
const typeCode = async (code = '123456') => userEvent.type(await screen.findByTestId('move-user-stepup-code'), code);

/** Up to the code field, with the first organization and role. */
async function toStepUp() {
  answers.push(stepUpRequired);
  const callbacks = show();
  await chooseOrg();
  await chooseRole();
  await submit();
  await screen.findByTestId('move-user-stepup');
  return callbacks;
}

describe('MoveUserToOrgDialog — what is chosen', () => {
  it('offers the organizations that can take a member, and that organization\'s own roles', async () => {
    show();
    await chooseOrg();
    await screen.findByRole('option', { name: 'Org Admin' });
    expect(screen.getByRole('option', { name: 'Brightside Law' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Closed Shop' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Partner Admin' })).toBeNull();
  });

  it('asks for no organization where the page implies it', async () => {
    show({ org: { id: 'org-1', name: 'Acme Dental' } });
    expect(await screen.findByTestId('move-user-role')).toBeInTheDocument();
    expect(screen.queryByTestId('move-user-org')).toBeNull();
    expect(screen.getByTestId('move-user-dialog')).toHaveTextContent('becomes a member of Acme Dental');
  });

  it('sends nothing until everything is chosen, and names what is missing', async () => {
    show();
    await chooseOrg();
    expect(screen.getByTestId('move-user-missing')).toHaveTextContent('Role');
    await chooseRole();
    await userEvent.selectOptions(await screen.findByTestId('move-user-site-access'), 'selected');
    await submit();
    expect(screen.getByTestId('move-user-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(moves()).toHaveLength(0);
  });

  it('drops the role and the sites with the organization they belong to', async () => {
    show();
    await chooseOrg();
    await chooseRole();
    await chooseSite('site-a');
    await chooseOrg('org-2');
    await screen.findByRole('option', { name: 'Org Admin' });
    expect(screen.getByTestId('move-user-role')).toHaveValue('');
    expect(screen.getByTestId('move-user-site-access')).toHaveValue('all');
  });

  it('has nothing to fill in for someone who is not active', () => {
    show({ user: { ...PAT, status: 'invited' } });
    expect(screen.getByTestId('move-user-not-active')).toHaveTextContent('Only an active account can be moved');
    expect(screen.queryByTestId('move-user-submit')).toBeNull();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('says that the organizations or the roles could not be loaded, and reads them again', async () => {
    reads['/orgs/organizations'] = () => json({}, 500);
    show();
    const retry = await screen.findByTestId('move-user-orgs-error-retry');
    reads['/orgs/organizations'] = () => page(ORGS);
    reads['/roles'] = () => json({}, 500);
    await userEvent.click(retry);
    await chooseOrg();
    expect(await screen.findByTestId('move-user-roles-error')).toBeInTheDocument();
  });
});

describe('MoveUserToOrgDialog — consequences', () => {
  it('are on screen before anything is sent', async () => {
    show();
    await chooseOrg();
    const box = screen.getByTestId('move-user-consequences');
    for (const text of [/lose access to every other organization/, /signed out everywhere/, /API key they created themselves.*revoked/, /no longer assigned/, /no single step that undoes/]) {
      expect(box).toHaveTextContent(text);
    }
    expect(moves()).toHaveLength(0);
  });

  it('list the active keys the person created, over all organizations, and which of them stay', async () => {
    show();
    await chooseOrg();
    const revoked = await screen.findByTestId('move-user-keys-revoked');
    expect(revoked).toHaveTextContent('Active API keys the move revokes (1)');
    expect(within(revoked).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Reporting brz_aaaa · Acme Dental']);
    const kept = screen.getByTestId('move-user-keys-kept');
    expect(kept).toHaveTextContent('which keep working (1)');
    expect(within(kept).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Nightly export brz_cccc · Brightside Law']);
    const read = vi.mocked(fetchWithAuth).mock.calls.find(([path]) => String(path).startsWith('/api-keys'));
    expect(read![1]).toMatchObject({ skipOrgIdInjection: true });
  });

  it('leave out a group of keys that is empty', async () => {
    reads['/api-keys'] = () => page(KEYS.filter((key) => key.principalType === 'human'));
    show();
    await chooseOrg();
    await screen.findByTestId('move-user-keys-revoked');
    expect(screen.queryByTestId('move-user-keys-kept')).toBeNull();
  });

  it('say that the keys could not be read instead of listing none', async () => {
    reads['/api-keys'] = () => json({}, 500);
    show();
    await chooseOrg();
    expect(await screen.findByTestId('move-user-keys-error')).toHaveTextContent('could not be loaded');
  });

  it('do not ask for keys or sites the viewer may not read', async () => {
    granted.delete('organizations:read');
    granted.delete('sites:read');
    show();
    await chooseOrg();
    await chooseRole();
    const paths = vi.mocked(fetchWithAuth).mock.calls.map(([path]) => String(path));
    expect(paths.some((path) => /api-keys|orgs\/sites/.test(path))).toBe(false);
    expect(screen.getByTestId('move-user-consequences')).toHaveTextContent('API key they created themselves');
  });

  it.each([
    ['the same sign-in', () => json({ data: [{ status: 'active', enforceSSO: false }] }), /same password or passkey and the same MFA/],
    ['enforced single sign-on', () => json({ data: [{ status: 'active', enforceSSO: true }] }), /Acme Dental enforces single sign-on/],
    ['both when it could not be read', () => json({}, 500), /if it enforces single sign-on/],
  ])('name how they sign in afterwards: %s', async (_case, answer, text) => {
    reads['/sso/providers'] = answer;
    show();
    await chooseOrg();
    await waitFor(() => expect(screen.getByTestId('move-user-sign-in')).toHaveTextContent(text));
  });
});

describe('MoveUserToOrgDialog — step-up', () => {
  it('asks for a factor only when the server does, and moves with a grant for exactly these choices', async () => {
    answers = [stepUpRequired, () => json({ success: true })];
    const { onMoved } = show();
    await chooseOrg();
    await chooseRole();
    await chooseSite('site-b');
    expect(screen.queryByTestId('move-user-stepup')).toBeNull();
    await submit();
    await waitFor(() => expect(screen.getByTestId('move-user-stepup-code')).toHaveFocus());
    expect(moves()[0]![0]).toBe('/users/u-pat/move-to-org');
    expect(sent(0)).toEqual({ orgId: 'org-1', roleId: 'role-admin', siteIds: ['site-b'] });
    expect(mint).not.toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();

    await typeCode();
    await submit();
    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
    expect(mint).toHaveBeenCalledWith({
      operation: 'user_move_org',
      resource: { userId: 'u-pat', orgId: 'org-1', roleId: 'role-admin', siteIds: ['site-b'] },
      reauth: { method: 'totp', code: '123456' },
    });
    expect(sent(1)).toEqual({ orgId: 'org-1', roleId: 'role-admin', siteIds: ['site-b'], stepUpGrant: 'grant-1' });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Pat Example was moved to Acme Dental' }));
  });

  it('is not asked for where the server has it turned off', async () => {
    answers = [() => json({ success: true })];
    const { onMoved } = show();
    await chooseOrg();
    await chooseRole();
    await submit();
    await waitFor(() => expect(onMoved).toHaveBeenCalled());
    expect(sent(0)).toEqual({ orgId: 'org-1', roleId: 'role-admin' });
    expect(mint).not.toHaveBeenCalled();
  });

  it('uses a passkey when there is one', async () => {
    passkeys = [{ id: 'pk' }];
    await toStepUp();
    expect(screen.getByTestId('move-user-stepup-passkey')).toBeInTheDocument();
    answers.push(() => json({ success: true }));
    await submit();
    await waitFor(() => expect(moves()).toHaveLength(2));
    expect(mint).toHaveBeenCalledWith(expect.objectContaining({
      reauth: { method: 'passkey' },
      resource: { userId: 'u-pat', orgId: 'org-1', roleId: 'role-admin', siteIds: null },
    }));
  });

  it('says so when the viewer has no factor for it', async () => {
    me = { mfaMethod: null, totpEnrolled: false };
    await toStepUp();
    expect(screen.getByTestId('move-user-no-factor')).toHaveTextContent('authenticator app or a passkey');
    await submit();
    expect(moves()).toHaveLength(1);
  });

  describe('with a text-message code', () => {
    const SMS = { mfaEnabled: true, mfaMethod: 'sms', totpEnrolled: false };
    const send = () => userEvent.click(screen.getByTestId('move-user-stepup-send-sms'));
    beforeEach(() => { me = SMS; });

    it('sends one on request, and confirms with it', async () => {
      await toStepUp();
      expect(sendSms).not.toHaveBeenCalled();
      expect(screen.queryByTestId('move-user-stepup-code')).toBeNull();
      await submit();
      expect(mint).not.toHaveBeenCalled();
      await send();
      await waitFor(() => expect(screen.getByTestId('move-user-stepup-code')).toHaveFocus());
      expect(screen.getByRole('status')).toHaveTextContent('A code was sent to your phone.');
      await typeCode();
      answers.push(() => json({ success: true }));
      await submit();
      await waitFor(() => expect(moves()).toHaveLength(2));
      expect(sendSms).toHaveBeenCalledTimes(1);
      expect(mint).toHaveBeenCalledWith(expect.objectContaining({
        operation: 'user_move_org',
        reauth: { method: 'sms', code: '123456' },
      }));
      expect(sent(1).stepUpGrant).toBe('grant-1');
    });

    it('says that none could be sent, and sends another on request', async () => {
      sendSms.mockRejectedValueOnce(new StepUpMintError('unavailable', 'raw', 429));
      await toStepUp();
      await send();
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not send a code');
      expect(screen.queryByTestId('move-user-stepup-code')).toBeNull();
      await send();
      await screen.findByTestId('move-user-stepup-code');
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('keeps the code of a wrong try, and asks for a new one when the grant was refused', async () => {
      mint.mockRejectedValueOnce(new StepUpMintError('invalid_factor', 'raw'));
      await toStepUp();
      await send();
      await typeCode('111111');
      await submit();
      await screen.findByTestId('move-user-error');
      answers.push(stepUpRequired);
      await typeCode();
      await submit();
      await waitFor(() => expect(moves()).toHaveLength(2));
      await waitFor(() => expect(screen.queryByTestId('move-user-stepup-code')).toBeNull());
      expect(screen.getByTestId('move-user-stepup-send-sms')).toBeInTheDocument();
    });

    it('forgets it with a changed choice', async () => {
      await toStepUp();
      await send();
      await typeCode();
      await chooseRole('role-viewer');
      answers.push(stepUpRequired);
      await submit();
      await screen.findByTestId('move-user-stepup-send-sms');
      expect(screen.queryByTestId('move-user-stepup-code')).toBeNull();
    });

    it('is not offered beside a stronger factor', async () => {
      passkeys = [{ id: 'pk' }];
      await toStepUp();
      expect(screen.getByTestId('move-user-stepup-passkey')).toBeInTheDocument();
      expect(screen.queryByTestId('move-user-stepup-send-sms')).toBeNull();
    });

    it.each<[string, () => void]>([
      ['the policy does not allow SMS', () => { mfaOptions.allowedMethods.sms = false; }],
      ['the phone is not verified', () => { mfaOptions.phoneConfigured = false; }],
      ['two-factor authentication is not on for the account', () => { me = { ...SMS, mfaEnabled: false }; }],
    ])('is not offered when %s', async (_reason, arrange) => {
      arrange();
      await toStepUp();
      expect(screen.getByTestId('move-user-no-factor')).toBeInTheDocument();
      expect(screen.queryByTestId('move-user-stepup-send-sms')).toBeNull();
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['role', () => chooseRole('role-viewer')],
    ['sites', () => chooseSite('site-a')],
    ['organization', () => chooseOrg('org-2')],
  ])('starts over when the %s changes after it was asked for', async (choice, change) => {
    await toStepUp();
    await typeCode();
    await change();
    expect(screen.queryByTestId('move-user-stepup')).toBeNull();
    if (choice !== 'role') return;
    answers.push(stepUpRequired);
    await submit();
    await screen.findByTestId('move-user-stepup-code');
    expect(sent(1)).toEqual({ orgId: 'org-1', roleId: 'role-viewer' });
    expect(screen.getByTestId('move-user-stepup-code')).toHaveValue('');
    expect(mint).not.toHaveBeenCalled();
  });

  it('a wrong code sends nothing and leaves the step for another try', async () => {
    mint.mockRejectedValue(new StepUpMintError('invalid_factor', 'raw'));
    await toStepUp();
    await typeCode();
    await submit();
    expect(await screen.findByTestId('move-user-error')).toBeInTheDocument();
    expect(moves()).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId('move-user-stepup-code')).toHaveFocus());
    expect(screen.getByTestId('move-user-stepup-code')).toHaveValue('');
  });

  it('mints a new grant when the server did not take the last one', async () => {
    await toStepUp();
    answers.push(stepUpRequired, () => json({ success: true }));
    await typeCode();
    await submit();
    expect(await screen.findByTestId('move-user-error')).toBeInTheDocument();
    mint.mockResolvedValue('grant-2');
    await typeCode('654321');
    await submit();
    await waitFor(() => expect(moves()).toHaveLength(3));
    expect(sent(2).stepUpGrant).toBe('grant-2');
  });

  it('does not send the move after the page went away while the factor was confirmed', async () => {
    let release!: (grant: string) => void;
    mint.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { unmount } = await toStepUp();
    await typeCode();
    await submit();
    unmount();
    release('late');
    await Promise.resolve();
    await Promise.resolve();
    expect(moves()).toHaveLength(1);
  });
});

describe('MoveUserToOrgDialog — while it runs', () => {
  it('sends once for two presses, and does not close under a running request', async () => {
    let release!: (response: Response) => void;
    answers = [() => new Promise<Response>((resolve) => { release = resolve; })];
    const { onClose, onMoved } = show();
    await chooseOrg();
    await chooseRole();
    await submit();
    await submit();
    await userEvent.click(screen.getByTestId('move-user-cancel'));
    await userEvent.keyboard('{Escape}');
    expect(moves()).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('move-user-role')).toBeDisabled();
    release(json({ success: true }));
    await waitFor(() => expect(onMoved).toHaveBeenCalled());
  });
});

describe('MoveUserToOrgDialog — refusals', () => {
  async function refused(body: Record<string, unknown>, status = 409) {
    answers = [() => json({ error: 'raw server text', ...body }, status)];
    const callbacks = show();
    await chooseOrg();
    await chooseRole();
    await submit();
    return { ...callbacks, alert: await screen.findByTestId('move-user-error') };
  }

  it.each([
    ['USER_MOVE_SELF', /can't move yourself/],
    ['USER_MOVE_PLATFORM_ADMIN', /platform administrator/],
    ['USER_MOVE_OTHER_PARTNER', /also belongs to another partner/],
    ['USER_MOVE_NOT_ACTIVE', /Only an active account/],
    ['USER_MOVE_OUTRANKED', /role on your team is above yours/],
    ['ACCESS_DENIED', /your own role does not have/],
    ['NOT_FOUND', /no longer on your team/],
    ['CONFLICT', /Nobody was moved/],
  ])('%s has its own text, in the dialog only', async (code, text) => {
    const { alert, onMoved, onListStale } = await refused({ code });
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent('raw server text');
    expect(showToast).not.toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();
    expect(onListStale).toHaveBeenCalledTimes(1);
  });

  it('USER_MOVE_HAS_ORG_MEMBERSHIP names the organizations and links to their users', async () => {
    const { alert } = await refused({ code: 'USER_MOVE_HAS_ORG_MEMBERSHIP', orgIds: ['org-3', 'org-unknown'] });
    expect(within(alert).getByRole('link', { name: 'Closed Shop' })).toHaveAttribute('href', '/organizations/org-3#users');
    expect(within(alert).getByRole('link', { name: 'org-unknown' })).toBeInTheDocument();
  });

  it('USER_MOVE_OWNS_SERVICE_PRINCIPALS names them and links to their page', async () => {
    const { alert } = await refused({
      code: 'USER_MOVE_OWNS_SERVICE_PRINCIPALS',
      servicePrincipals: [{ id: 'sp-1', name: 'Nightly export' }, { id: 'sp-2', name: 'Ticket sync' }],
    });
    expect(within(alert).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Nightly export', 'Ticket sync']);
    expect(within(alert).getByTestId('move-user-open-principals')).toHaveAttribute('href', '/settings/partner-service-principals');
  });

  it('USER_MOVE_NO_SIGN_IN links to single sign-on', async () => {
    const { alert } = await refused({ code: 'USER_MOVE_NO_SIGN_IN' });
    expect(within(alert).getByTestId('move-user-open-sso')).toHaveAttribute('href', '/settings/sso');
  });

  it('VALIDATION_FAILED reads the choices again, and never widens the sites', async () => {
    answers = [() => json({ error: 'raw', code: 'VALIDATION_FAILED' }, 400)];
    show();
    await chooseOrg();
    await chooseRole();
    await chooseSite('site-b');
    reads['/orgs/sites'] = () => page([SITES[0]!]);
    await submit();
    expect(await screen.findByTestId('move-user-error')).toHaveTextContent('Choose them again');
    expect(screen.getByTestId('move-user-site-access')).toHaveValue('selected');
    expect(screen.getByTestId('move-user-missing')).toHaveTextContent('Sites');
    await userEvent.click(screen.getByTestId('move-user-site-search'));
    await waitFor(() => expect(screen.queryByTestId('move-user-site-option-site-b')).toBeNull());
    expect(screen.getByTestId('move-user-submit')).toHaveAttribute('aria-disabled', 'true');
  });

  it('goes away with a changed choice', async () => {
    await refused({ code: 'ACCESS_DENIED' }, 403);
    await chooseRole('role-viewer');
    expect(screen.queryByTestId('move-user-error')).toBeNull();
  });

  it.each([
    ['a server fault', () => json({ error: 'boom' }, 500)],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says that the move may have happened after %s', async (_case, answer) => {
    answers = [answer];
    const { onListStale, onMoved } = show();
    await chooseOrg();
    await chooseRole();
    await submit();
    expect(await screen.findByTestId('move-user-error')).toHaveTextContent('may already have been moved');
    expect(onListStale).toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();
  });

  it('an ended session goes to sign-in', async () => {
    answers = [() => json({ error: 'raw' }, 401)];
    show();
    await chooseOrg();
    await chooseRole();
    await submit();
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalled());
    expect(screen.queryByTestId('move-user-error')).toBeNull();
  });
});
