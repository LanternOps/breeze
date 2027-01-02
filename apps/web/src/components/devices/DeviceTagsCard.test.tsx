import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceTagsCard from './DeviceTagsCard';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
// A person who may change the device; what a reader sees is in the *.readers.test.tsx files.
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

function Card({ start }: { start: string[] }) {
  const [tags, setTags] = useState(start);
  return <DeviceTagsCard deviceId="dev-1" tags={tags} onSaved={setTags} />;
}

/** The card with its editor opened by key. `answer` ends the save. */
async function edit(start: string[]) {
  let answer!: (response: Response) => void;
  fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  const user = userEvent.setup();
  render(<Card start={start} />);
  pencil().focus();
  await user.keyboard('{Enter}');
  expect(field()).toHaveFocus();
  return { user, answer: (response: Response) => act(async () => answer(response)) };
}
const pencil = () => screen.getByRole('button', { name: 'Edit tags' });
const field = () => screen.getByRole('textbox', { name: 'Add a tag' });
const button = (name: string) => screen.getByRole('button', { name });
/** Longer than the list hook waits before it looks where the focus is. */
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 80)); });

beforeEach(() => vi.clearAllMocks());

describe('the tags of a device with the keyboard (#14905)', () => {
  it.each([
    ['Cancel', async (user: ReturnType<typeof userEvent.setup>) => { button('Cancel: Tags').focus(); await user.keyboard('{Enter}'); }],
    ['Escape', async (user: ReturnType<typeof userEvent.setup>) => { await user.keyboard('{Escape}'); }],
    ['Save without a change', async (user: ReturnType<typeof userEvent.setup>) => { button('Save: Tags').focus(); await user.keyboard('{Enter}'); }],
  ])('%s gives the focus to the pencil', async (_name, leave) => {
    const { user } = await edit(['lab']);
    await leave(user);
    await waitFor(() => expect(pencil()).toHaveFocus());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Save keeps the focus while it saves, sends once, and gives it to the pencil', async () => {
    const { user, answer } = await edit([]);
    await user.keyboard('kiosk');
    const save = button('Save: Tags');
    save.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await user.click(button('Cancel: Tags'));
    field().focus();
    await user.keyboard('{Escape}');
    expect(field()).toHaveFocus();
    save.focus();
    await answer(json({ success: true }));
    await waitFor(() => expect(pencil()).toHaveFocus());
    expect(screen.getByText('kiosk')).toBeInTheDocument();
  });

  it('a refusal is said once, by its toast, and stays as text; Save has the focus and works again', async () => {
    const { user, answer } = await edit([]);
    await user.keyboard('kiosk');
    button('Save: Tags').focus();
    await user.keyboard('{Enter}');
    await answer(json({ error: 'Too many tags' }, 400));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(within(screen.getByTestId('device-tags')).getByText('Too many tags')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button('Save: Tags')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('Add by key gives the focus back to the field: the button is off once it is empty', async () => {
    const { user } = await edit([]);
    await user.keyboard('kiosk');
    button('Add').focus();
    await user.keyboard('{Enter}');
    expect(button('Remove tag kiosk')).toBeInTheDocument();
    expect(field()).toHaveFocus();
  });

  it('nothing in the editor changes while it saves: the answer would drop it', async () => {
    const { user, answer } = await edit(['lab']);
    await user.keyboard('kiosk');
    await user.click(button('Save: Tags'));
    await user.click(button('Remove tag lab'));
    await user.type(field(), 'late{Enter}');
    expect(button('Remove tag lab')).toBeInTheDocument();
    expect(field()).toHaveValue('kiosk');
    await user.click(button('Add'));
    expect(field()).toHaveValue('kiosk');
    await answer(json({ success: true }));
    expect(await screen.findByText('kiosk')).toBeInTheDocument();
    expect(screen.getByText('lab')).toBeInTheDocument();
  });

  it('a removed tag gives the focus to the Remove that took its place, and the last one to the field', async () => {
    const { user } = await edit(['a', 'b', 'c']);
    button('Remove tag b').focus();
    await user.keyboard('{Enter}');
    await settle();
    expect(button('Remove tag c')).toHaveFocus();
    await user.keyboard('{Enter}');
    await settle();
    expect(button('Remove tag a')).toHaveFocus();
    await user.keyboard('{Enter}');
    await settle();
    expect(field()).toHaveFocus();
  });
});
