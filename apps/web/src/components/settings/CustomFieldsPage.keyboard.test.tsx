import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CustomFieldsPage from './CustomFieldsPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: unknown }) => unknown) => selector({ user: { permissions: [{ resource: 'devices', action: 'write' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
let answerPost: (response: Response) => void;

beforeEach(() => {
  window.location.hash = '';
  window.localStorage.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation((_url, init) => (init?.method === 'POST'
    ? new Promise((resolve) => { answerPost = resolve; })
    : Promise.resolve(json({ data: [] }))));
});

const openNew = async () => {
  const user = userEvent.setup();
  render(<CustomFieldsPage />);
  (await screen.findByTestId('custom-field-add')).focus();
  await user.keyboard('{Enter}');
  await screen.findByRole('dialog');
  return user;
};
const types = () => within(screen.getByRole('group', { name: 'Field Type' }));
const type = (name: RegExp) => types().getByRole('button', { name });
const choices = () => within(screen.getByRole('group', { name: 'Dropdown Choices' }));
const press = async (user: ReturnType<typeof userEvent.setup>, control: HTMLElement) => {
  control.focus();
  await user.keyboard('{Enter}');
};
const addChoices = async (user: ReturnType<typeof userEvent.setup>, ...labels: string[]) => {
  await press(user, type(/^Dropdown/));
  for (const [i, label] of labels.entries()) {
    await press(user, choices().getByRole('button', { name: 'Add Choice' }));
    await user.type(screen.getByRole('textbox', { name: `Label of choice ${i + 1}` }), label);
  }
};
const submit = () => screen.getByTestId('custom-field-submit');
const alertOfForm = () => within(screen.getByRole('dialog')).getByRole('alert');

describe('the form of a custom field by keyboard', () => {
  it('says which type is chosen', async () => {
    const user = await openNew();
    const pressed = () => types().getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent);
    expect(pressed()).toEqual([expect.stringMatching(/^Text/)]);
    await press(user, type(/^Number/));
    expect(pressed()).toEqual([expect.stringMatching(/^Number/)]);
    expect(type(/^Number/)).toHaveFocus();
    expect(type(/^Text/)).toHaveAttribute('aria-pressed', 'false');
  });

  it('pressing the chosen type again keeps the choices', async () => {
    const user = await openNew();
    await addChoices(user, 'Small');
    await press(user, type(/^Dropdown/));
    expect(screen.getByRole('textbox', { name: 'Label of choice 1' })).toHaveValue('Small');
  });

  it('names the fields and the bin of each choice', async () => {
    const user = await openNew();
    await addChoices(user, 'Small', 'Large');
    expect(screen.getByRole('textbox', { name: 'Value of choice 2' })).toHaveValue('large');
    expect(screen.getByRole('button', { name: 'Remove choice 1: Small' })).toBeInTheDocument();
    await press(user, screen.getByRole('button', { name: 'Add Choice' }));
    expect(screen.getByRole('button', { name: 'Remove choice 3' })).toBeInTheDocument();
  });

  it('after the bin the focus is on the bin of the next choice, and after the last one on Add', async () => {
    const user = await openNew();
    await addChoices(user, 'Small', 'Large');
    const bin = screen.getByRole('button', { name: 'Remove choice 1: Small' });
    await press(user, bin);
    const next = screen.getByRole('button', { name: 'Remove choice 1: Large' });
    // Another element: a name that changes under the focus is not read.
    expect(next).not.toBe(bin);
    expect(next).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Add Choice' })).toHaveFocus();
  });

  it('a refused Save is read out, and the field carries the reason until it is changed', async () => {
    const user = await openNew();
    const region = alertOfForm();
    expect(region).toBeEmptyDOMElement();
    await press(user, submit());
    expect(region).toHaveTextContent('Name is required');
    const first = region.firstElementChild;
    expect(screen.getByTestId('custom-field-name')).toBeInvalid();
    expect(screen.getByTestId('custom-field-name')).toHaveAccessibleDescription('Name is required');
    expect(submit()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(region).toHaveTextContent('Name is required');
    expect(region.firstElementChild).not.toBe(first);
    await user.type(screen.getByTestId('custom-field-name'), 'Rack');
    expect(screen.getByTestId('custom-field-name')).not.toHaveAttribute('aria-invalid');
    expect(region).toBeEmptyDOMElement();
  });

  it('ties the reason to the choices and to the limits', async () => {
    const user = await openNew();
    await user.type(screen.getByTestId('custom-field-name'), 'Rack');
    await addChoices(user, 'Small');
    await press(user, submit());
    expect(screen.getByRole('group', { name: 'Dropdown Choices' })).toHaveAccessibleDescription(/at least 2 choices/);
    await press(user, type(/^Number/));
    expect(alertOfForm()).toBeEmptyDOMElement();
    await user.type(screen.getByLabelText(/^Minimum/), '5');
    await user.type(screen.getByLabelText(/^Maximum/), '1');
    await press(user, submit());
    for (const label of [/^Minimum/, /^Maximum/]) {
      expect(screen.getByLabelText(label)).toBeInvalid();
      expect(screen.getByLabelText(label)).toHaveAccessibleDescription('The minimum cannot be larger than the maximum.');
    }
  });

  it('Save keeps the focus while it is sent, is sent once, and a refusal of the server is read by the toast only', async () => {
    const user = await openNew();
    await user.type(screen.getByTestId('custom-field-name'), 'Rack');
    await press(user, submit());
    expect(submit()).toBeEnabled();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    await press(user, screen.getByTestId('custom-field-name'));
    submit().focus();
    expect(posts()).toHaveLength(1);
    await act(async () => { answerPost(json({ error: 'The key is taken' }, 409)); });
    await waitFor(() => expect(submit()).toHaveAttribute('aria-disabled', 'false'));
    expect(submit()).toHaveFocus();
    expect(screen.getByRole('dialog')).toHaveTextContent('The key is taken');
    expect(alertOfForm()).toBeEmptyDOMElement();
  });
});
