import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TenantVariablesPage from './TenantVariablesPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: true, defaultOwnerScope: 'organization' }),
}));
const scope = { orgId: null as string | null };
vi.mock('@/hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: scope.orgId ? 'org' : 'all', orgId: scope.orgId, org: null, error: null }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
let answerPost: (response: Response) => void;

beforeEach(() => {
  scope.orgId = null;
  window.history.replaceState(null, '', '/');
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } } as never);
  fetchMock.mockReset();
  fetchMock.mockImplementation((_url, init) => (init?.method === 'POST'
    ? new Promise((resolve) => { answerPost = resolve; })
    : Promise.resolve(json({ data: [] }))));
});

const openNew = async () => {
  const user = userEvent.setup();
  render(<TenantVariablesPage />);
  await screen.findByTestId('tenant-variables-empty');
  screen.getByTestId('tenant-variable-create-button').focus();
  await user.keyboard('{Enter}');
  await screen.findByTestId('tenant-variable-editor');
  return user;
};
const field = (name: string) => screen.getByTestId(`tenant-variable-${name}`);
const press = async (user: ReturnType<typeof userEvent.setup>) => {
  field('save').focus();
  await user.keyboard('{Enter}');
};

describe('the form of a variable by keyboard', () => {
  it('a refused Save says what is missing in an alert, and each field carries its own reason', async () => {
    const user = await openNew();
    const region = screen.getAllByRole('alert').find((el) => field('editor').contains(el))!;
    expect(region).toBeEmptyDOMElement();
    for (const name of ['key-input', 'value-input', 'org-select']) expect(field(name)).not.toHaveAttribute('aria-invalid');
    await press(user);
    expect(region).toHaveTextContent('Enter a value.');
    expect(field('key-input')).toBeInvalid();
    expect(field('key-input')).toHaveAccessibleDescription(/lowercase/i);
    expect(field('value-input')).toBeInvalid();
    expect(field('value-input')).toHaveAccessibleDescription('Enter a value.');
    expect(field('org-select')).toBeInvalid();
    expect(field('org-select')).toHaveAccessibleDescription('Choose the organization the variable is for.');
    expect(field('save')).toHaveFocus();
    expect(posts()).toHaveLength(0);
  });

  it('a second refusal for the same reason is drawn anew, so that it is read again', async () => {
    const user = await openNew();
    await press(user);
    const first = field('issues');
    await press(user);
    expect(field('issues')).not.toBe(first);
  });

  it('a field that is changed loses its mark, and the others keep theirs', async () => {
    const user = await openNew();
    await press(user);
    await user.type(field('value-input'), 'x');
    expect(field('value-input')).not.toHaveAttribute('aria-invalid');
    expect(field('value-input')).not.toHaveAttribute('aria-describedby');
    expect(field('issues')).not.toHaveTextContent('Enter a value.');
    expect(field('key-input')).toBeInvalid();
  });

  it('a change of the owner takes the mark for the missing organization away', async () => {
    const user = await openNew();
    await press(user);
    await user.click(field('owner-partner'));
    expect(field('issues')).not.toHaveTextContent('Choose the organization');
  });

  it('Save keeps the focus while it is sent and after a refusal, and is sent once', async () => {
    scope.orgId = 'org-a';
    const user = await openNew();
    await user.type(field('key-input'), 'site_token');
    await user.type(field('value-input'), 'x');
    await press(user);
    expect(field('save')).toBeEnabled();
    expect(field('save')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(posts()).toHaveLength(1);
    await act(async () => { answerPost(json({ error: 'refused' }, 500)); });
    await waitFor(() => expect(field('save')).toHaveAttribute('aria-disabled', 'false'));
    expect(field('save')).toHaveFocus();
  });
});
