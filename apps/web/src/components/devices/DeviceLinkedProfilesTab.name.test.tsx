// The name of a link group, given and changed on the tab.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceLinkedProfilesTab from './DeviceLinkedProfilesTab';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./LinkedProfilesList', () => ({ LinkedProfilesList: () => null }));
const perms = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('../../lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => perms.granted.has(`${r}:${a}`) }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;

let name: string | null;
let answer: () => Promise<Response>;
const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url, init]) => [url, JSON.parse(String(init?.body))]);

beforeEach(() => {
  vi.clearAllMocks();
  perms.granted = new Set(['devices:read', 'devices:write']);
  name = 'Front desk PC';
  answer = async () => json({ id: 'g1' });
  fetchMock.mockImplementation(async (_url, init) =>
    init?.method === 'PATCH' ? answer() : json({ group: { id: 'g1', name, kind: 'multiboot' }, members: [] }));
});

const edit = async () => {
  render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
  await userEvent.click(await screen.findByRole('button', { name: 'Edit group name' }));
  return screen.getByRole('textbox', { name: 'Group name' });
};

describe('DeviceLinkedProfilesTab — the name of the group', () => {
  it('is changed on the tab, by the keyboard too, and the focus goes back', async () => {
    const field = await edit();
    expect(field).toHaveFocus();
    expect(field).toHaveValue('Front desk PC');
    expect(field).toHaveAttribute('maxlength', '255');
    await userEvent.clear(field);
    await userEvent.type(field, '  Reception PC {Enter}');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Reception PC' })).toBeInTheDocument());
    expect(patches()).toEqual([['/devices/link-groups/g1', { name: 'Reception PC' }]]);
    expect(screen.getByRole('button', { name: 'Edit group name' })).toHaveFocus();
  });

  it('an empty name takes the name away: the heading of the kind is shown again', async () => {
    await userEvent.clear(await edit());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { name: 'Linked boot profiles' })).toBeInTheDocument();
    expect(patches()[0]![1]).toEqual({ name: null });
  });

  it('a group without a name starts with an empty field', async () => {
    name = null;
    expect(await edit()).toHaveValue('');
  });

  it('Escape and Cancel change nothing, and nothing is sent for the same name', async () => {
    await userEvent.type(await edit(), 'x{Escape}');
    expect(screen.getByRole('heading', { name: 'Front desk PC' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit group name' }));
    expect(screen.getByRole('textbox')).toHaveValue('Front desk PC');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(patches()).toEqual([]);
  });

  it('a second press sends nothing more, and a refusal keeps what was typed', async () => {
    let arrive!: (response: Response) => void;
    answer = () => new Promise((resolve) => { arrive = resolve; });
    const field = await edit();
    await userEvent.type(field, ' 2');
    fireEvent.submit(field);
    fireEvent.submit(field);
    expect(patches()).toHaveLength(1);
    await act(async () => arrive(json({ error: 'Refused' }, 409)));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Refused' }));
    expect(screen.getByRole('textbox')).toHaveValue('Front desk PC 2');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('is only read by a person who may not change the group', async () => {
    perms.granted = new Set(['devices:read']);
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
    expect(await screen.findByRole('heading', { name: 'Front desk PC' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit group name' })).toBeNull();
  });
});
