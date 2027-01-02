import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // The record header reads the org store, which registers with auth on import.
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// The allowlist question has its own suite (useAllowlistConfirm.test.tsx); here no software policy is linked.
const softwareLink = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock('../../software/allowlistReach', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../software/allowlistReach')>()),
  readPolicySoftwareLink: softwareLink,
  readAllowlistRisk: vi.fn(async () => ({ uninstalls: true, unread: false, name: 'Approved apps', titles: 1 })),
  readDirectImpact: vi.fn(async () => ({ count: 3, atLeast: false })),
}));

import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { i18n } from '@/lib/i18n';
import { RecordHeader } from '@/components/shared/record';
import { policyHeader } from './PolicyHeader';
import { usePolicyStateActions, type PolicyStateActionsOptions } from './PolicyStateActions';
import type { ConfigPolicyReach } from '../appliesTo/appliesToApi';

const fetchMock = vi.mocked(fetchWithAuth);
const res = (status: number, payload: unknown): Response =>
  ({
    ok: status < 400,
    status,
    statusText: 'x',
    json: vi.fn().mockResolvedValue(payload),
    text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
    headers: new Headers({ 'content-type': 'application/json' }),
    clone() {
      return this;
    },
  }) as unknown as Response;

const reach = (direct: number, throughChildren = 0, partial = false): ConfigPolicyReach => ({
  direct,
  throughChildren,
  organizations: 1,
  ...(partial ? { partial: true as const } : {}),
});

type Props = PolicyStateActionsOptions & { policyId: string; status: 'active' | 'inactive' | 'archived'; onCopy?: () => void };

/** The state actions as the policy page draws them: in the record header. */
function PolicyStateActions({ onCopy, ...options }: Props) {
  const { actions, error, dialog } = usePolicyStateActions(options);
  return (
    <>
      <RecordHeader
        kind="policy"
        id={options.policyId}
        record={{ id: options.policyId }}
        spec={policyHeader({
          name: 'Standard Workstation',
          status: options.status,
          orgId: null,
          parentPolicy: null,
          childPolicies: [],
          canOpenParent: true,
          readOnly: options.readOnly,
          readOnlyReason: null,
          stateActions: actions,
          stateError: error,
          onCopy,
        })}
        can={() => true}
        testId="config-policy-record"
      />
      {dialog}
    </>
  );
}

const more = () => screen.getByTestId('config-policy-record-more');
/** Opens More and picks an item, as a user does. */
const choose = (testId: string) => {
  fireEvent.click(more());
  fireEvent.click(screen.getByTestId(testId));
};

const renderActions = (props: Partial<Props> = {}) => {
  const onChanged = vi.fn();
  render(
    <PolicyStateActions
      policyId="pol-1"
      status="inactive"
      reach={reach(212)}
      childPolicyCount={0}
      readOnly={false}
      onChanged={onChanged}
      {...props}
    />,
  );
  return { onChanged };
};

const patchBodies = () =>
  fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')
    .map(([url, init]) => ({ url, body: JSON.parse(String((init as RequestInit).body)) }));

describe('PolicyStateActions (plan W03c F3)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });

  it('Activate asks before a default-deny allowlist reaches devices, and Cancel writes nothing (#3381)', async () => {
    softwareLink.mockResolvedValueOnce('sw-1');
    const { onChanged } = renderActions();
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    expect(await screen.findByTestId('allowlist-confirm-effect')).toHaveTextContent('from up to 3 devices');
    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(screen.getByTestId('config-policy-activate')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(patchBodies()).toEqual([]);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('Activate states its reach and patches status', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { id: 'pol-1', status: 'active' }));
    const { onChanged } = renderActions();
    const activate = screen.getByTestId('config-policy-activate');
    // Activating starts enforcing on the devices it targets directly.
    expect(activate).toHaveTextContent('Activate · reaches 212 devices');
    fireEvent.click(activate);
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('active'));
    expect(patchBodies()).toEqual([{ url: '/configuration-policies/pol-1', body: { status: 'active' } }]);
  });

  it('Activate on a partial reach says "at least"; an unknown reach states no count', () => {
    renderActions({ reach: reach(212, 0, true) });
    expect(screen.getByTestId('config-policy-activate')).toHaveTextContent('Activate · reaches at least 212 devices');
  });

  it('Activate with an unknown reach states no count', () => {
    renderActions({ reach: null });
    expect(screen.getByTestId('config-policy-activate')).toHaveTextContent(/^Activate$/);
  });

  it('Deactivate says what changes on devices before it patches', async () => {
    fetchMock.mockResolvedValueOnce(res(200, { id: 'pol-1', status: 'inactive' }));
    const { onChanged } = renderActions({ status: 'active', reach: reach(200, 148), childPolicyCount: 3 });
    choose('config-policy-deactivate');
    // Nothing is written until the confirm.
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('200 devices');
    // A parent is never inert: policies based on it keep its settings.
    expect(dialog).toHaveTextContent('3 policies');
    expect(dialog).toHaveTextContent('148 devices');
    fireEvent.click(screen.getByTestId('config-policy-deactivate-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('inactive'));
    expect(patchBodies()).toEqual([{ url: '/configuration-policies/pol-1', body: { status: 'inactive' } }]);
  });

  it('Deactivate on a policy that targets no visible device says so plainly', () => {
    renderActions({ status: 'active', reach: reach(0, 148), childPolicyCount: 3 });
    choose('config-policy-deactivate');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('It targets no devices you can see directly.');
    expect(dialog).not.toHaveTextContent('they stop receiving');
    expect(dialog).toHaveTextContent('3 policies, 148 devices');
  });

  it('Deactivate never runs the arming gate', async () => {
    // Only the status PATCH: no client-side arming check, no pre-read, and no
    // extra field the server's activation gate would look at.
    fetchMock.mockResolvedValueOnce(res(200, { id: 'pol-1', status: 'inactive' }));
    const { onChanged } = renderActions({ status: 'active' });
    choose('config-policy-deactivate');
    fireEvent.click(screen.getByTestId('config-policy-deactivate-confirm'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('inactive'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(patchBodies()[0].body).toEqual({ status: 'inactive' });
    expect(screen.queryByTestId('config-policy-state-error')).toBeNull();
  });

  it('a 403 from the arming gate is shown, not swallowed', async () => {
    // The body checkOemUpdatesArmAllowed returns on PATCH /:id status=active.
    fetchMock.mockResolvedValueOnce(
      res(403, {
        error: 'Turning on vendor updates needs the devices.execute permission.',
        code: 'oem_updates_execute_required',
      }),
    );
    const { onChanged } = renderActions();
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    const alert = await screen.findByTestId('config-policy-state-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toBe(
      i18n.t('policies:configurationPolicies.policyStateActions.activateExecuteRequired'),
    );
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a 403 from the automation gate on activation gets its own copy (#13622)', async () => {
    fetchMock.mockResolvedValueOnce(
      res(403, { error: 'This policy has automations that run scripts...', code: 'AUTOMATION_EXECUTE_REQUIRED' }),
    );
    const { onChanged } = renderActions();
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    const alert = await screen.findByTestId('config-policy-state-error');
    expect(alert.textContent).toBe(
      i18n.t('policies:configurationPolicies.policyStateActions.activateAutomationExecuteRequired'),
    );
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('an inactive policy can be archived, and an archived one restored to inactive', async () => {
    fetchMock.mockResolvedValue(res(200, {}));
    const first = renderActions();
    choose('config-policy-archive');
    await waitFor(() => expect(first.onChanged).toHaveBeenCalledWith('archived'));
    expect(patchBodies().at(-1)!.body).toEqual({ status: 'archived' });

    cleanup();
    const second = renderActions({ status: 'archived' });
    expect(screen.queryAllByTestId('config-policy-activate')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('config-policy-record-more'));
    const restore = screen.getByRole('menuitem', { name: 'Restore' });
    expect(restore).toHaveAccessibleDescription('Restores the policy as Inactive.');
    fireEvent.click(restore);
    await waitFor(() => expect(second.onChanged).toHaveBeenCalledWith('inactive'));
    expect(patchBodies().at(-1)!.body).toEqual({ status: 'inactive' });
    // The result says it once more.
    expect(showToast).toHaveBeenLastCalledWith({ type: 'success', message: 'Policy restored as Inactive' });
  });

  it('renders no control for a read-only viewer', () => {
    const { container } = render(
      <PolicyStateActions
        policyId="pol-1"
        status="active"
        reach={reach(5)}
        childPolicyCount={0}
        readOnly
        onChanged={vi.fn()}
      />,
    );
    expect(container.querySelector('button')).toBeNull();
  });
});

describe('Activate on a policy that applies nowhere (W03d C3)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });

  it('asks for the applies-to decision instead of activating, and claims no reach', () => {
    const onActivateRequest = vi.fn();
    renderActions({ reach: reach(0), onActivateRequest });
    const activate = screen.getByTestId('config-policy-activate');
    expect(activate).toHaveTextContent(/^Activate$/);
    fireEvent.click(activate);
    expect(onActivateRequest).toHaveBeenCalledTimes(1);
    expect(patchBodies()).toEqual([]);
  });

  it('without the request, Activate still PATCHes directly (a policy that applies somewhere)', async () => {
    fetchMock.mockResolvedValue(res(200, { id: 'pol-1', status: 'active' }));
    const { onChanged } = renderActions();
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('active'));
    expect(patchBodies()).toEqual([{ url: '/configuration-policies/pol-1', body: { status: 'active' } }]);
  });
});

describe('the state actions in the shared record header (#14904)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
  });
  const menu = () => {
    fireEvent.click(more());
    return screen.getAllByRole('menuitem').map((el) => el.getAttribute('data-testid'));
  };

  it.each([
    ['active', false, ['config-policy-copy', 'config-policy-deactivate']],
    ['inactive', true, ['config-policy-copy', 'config-policy-archive']],
    ['archived', true, ['config-policy-copy', 'config-policy-restore']],
  ] as const)('%s: Activate is the one primary action (%s), the rest are under More', (status, activate, items) => {
    renderActions({ status, onCopy: vi.fn() });
    const inFront = screen.getAllByRole('button').filter((el) => el !== more());
    expect(inFront.map((el) => el.getAttribute('data-testid'))).toEqual(activate ? ['config-policy-activate'] : []);
    expect(menu()).toEqual(items);
  });

  it('Deactivate asks in the dialog it always had, and cancelling writes nothing', () => {
    const { onChanged } = renderActions({ status: 'active', reach: reach(2, 5), childPolicyCount: 1 });
    choose('config-policy-deactivate');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog')).toHaveTextContent('1 policy, 5 devices');
    expect(screen.queryByTestId('config-policy-record-confirm')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('while a change is under way no other can start, and the actions say why', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const { onChanged } = renderActions();
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    expect(screen.getByTestId('config-policy-activate')).toHaveAttribute('aria-disabled', 'true');
    choose('config-policy-archive');
    expect(screen.getByTestId('config-policy-archive')).toHaveTextContent('The policy state is being changed.');
    fireEvent.click(screen.getByTestId('config-policy-activate'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    answer(res(200, { id: 'pol-1', status: 'active' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('active'));
    expect(screen.getByTestId('config-policy-activate')).not.toHaveAttribute('aria-disabled');
  });
});
