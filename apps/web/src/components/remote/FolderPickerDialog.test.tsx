import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import FolderPickerDialog from './FolderPickerDialog';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });
const listing = (path: string, ...names: string[]) =>
  answer({ path, data: names.map((name) => ({ name, path: `${path === '/' ? '' : path}/${name}`, type: 'directory' })) });

/** Requests that wait until the test answers them, by folder. */
let waiting: Array<{ path: string; settle: (response: Response) => Promise<void> }> = [];
const reply = async (path: string, response: Response) => {
  await waitFor(() => expect(waiting.some((entry) => entry.path === path)).toBe(true));
  const index = waiting.findIndex((entry) => entry.path === path);
  await waiting.splice(index, 1)[0]!.settle(response);
};

beforeEach(() => {
  waiting = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation((url) => new Promise((resolve) => {
    waiting.push({
      path: new URL(String(url), 'http://x').searchParams.get('path')!,
      settle: (response) => act(async () => { resolve(response); await new Promise((done) => setTimeout(done, 0)); }),
    });
  }));
});

const onSelect = vi.fn();
const picker = (props: Partial<Parameters<typeof FolderPickerDialog>[0]> = {}) => (
  <FolderPickerDialog open title="Copy to" deviceId="d" initialPath="/srv" itemNames={['a.txt']} onSelect={onSelect} onClose={() => {}} {...props} />
);
const shown = () => screen.getByTestId('folder-picker-path').textContent;
const select = () => screen.getByRole('button', { name: 'Select Folder' });

describe('FolderPickerDialog', () => {
  beforeEach(() => onSelect.mockReset());

  it('drops the late answer of an earlier folder: the folder that is sent is the one that is shown', async () => {
    render(picker());
    await reply('/srv', listing('/srv', 'slow', 'fast'));
    fireEvent.click(screen.getByText('slow'));
    // The way out of a slow folder: the breadcrumb of the root.
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    await reply('/', listing('/', 'opt'));
    expect(shown()).toBe('/');
    await reply('/srv/slow', listing('/srv/slow', 'deep'));
    expect(shown()).toBe('/');
    expect(screen.getByText('opt')).toBeInTheDocument();
    expect(screen.queryByText('deep')).toBeNull();
    fireEvent.click(select());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('a late failure of an earlier folder does not cover the folder that is shown', async () => {
    render(picker());
    await reply('/srv', listing('/srv', 'slow'));
    fireEvent.click(screen.getByText('slow'));
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    await reply('/', listing('/', 'opt'));
    await reply('/srv/slow', answer({ error: 'Access is denied.' }, 500));
    expect(screen.queryByText('Access is denied.')).toBeNull();
    expect(screen.getByText('opt')).toBeInTheDocument();
  });

  it('an earlier answer does not end the wait for the folder that was chosen last', async () => {
    render(picker());
    await reply('/srv', listing('/srv', 'slow'));
    fireEvent.click(screen.getByText('slow'));
    fireEvent.click(screen.getByRole('button', { name: '/' }));
    await reply('/srv/slow', listing('/srv/slow'));
    expect(select()).toBeDisabled();
  });

  it('cannot choose a folder that could not be read, and Retry asks for that folder', async () => {
    render(picker());
    await reply('/srv', listing('/srv', 'locked'));
    fireEvent.click(screen.getByText('locked'));
    await reply('/srv/locked', answer({ error: 'Access is denied.' }, 500));
    expect(select()).toBeDisabled();
    expect(shown()).toBe('/srv/locked');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await reply('/srv/locked', listing('/srv/locked'));
    expect(select()).toBeEnabled();
    fireEvent.click(select());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('/srv/locked');
  });

  it('cannot choose before the first folder was read, also when it is opened again', async () => {
    const { rerender } = render(picker());
    expect(select()).toBeDisabled();
    rerender(picker({ open: false }));
    rerender(picker({ initialPath: '/opt' }));
    expect(select()).toBeDisabled();
    // The answer to the first opening comes now.
    await reply('/srv', listing('/srv'));
    expect(select()).toBeDisabled();
    expect(shown()).toBe('/opt');
    await reply('/opt', listing('/opt'));
    expect(shown()).toBe('/opt');
    expect(select()).toBeEnabled();
  });
});
