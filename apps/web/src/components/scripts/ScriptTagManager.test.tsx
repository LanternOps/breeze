import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import ScriptTagManager from './ScriptTagManager';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const TAGS = [{ id: 't1', name: 'Nightly', color: '#22c55e' }, { id: 't2', name: 'Patching', color: '#22c55e' }];
const SCRIPTS = [1, 2, 3, 4].map((n) => ({ id: `s${n}`, name: `Script ${n}`, tags: n === 1 ? ['t2'] : [] }));

const box = (n: number) => screen.getByText(`Script ${n}`).closest('label')!.querySelector('input')!;
const all = () => screen.getByTestId('script-tags-select-all') as HTMLInputElement;
const requests = () => fetchMock.mock.calls.map(([url, init]) => [String(url), JSON.parse(String(init?.body)) as unknown]);

async function applyNightly(count: number) {
  fireEvent.click(screen.getByRole('button', { name: 'Nightly' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply tags to selected scripts' }));
  await waitFor(() => expect(requests()).toHaveLength(count));
  return requests();
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
  render(<ScriptTagManager tags={TAGS} scripts={SCRIPTS} />);
});

describe('scripts that get the chosen tags', () => {
  it('sends the one script that is ticked, with the tags it had', async () => {
    fireEvent.click(box(1));
    expect(await applyNightly(1)).toEqual([['/scripts/s1', { tags: ['Patching', 'Nightly'] }]]);
  });

  it('sends every ticked script and none whose tick was taken away again', async () => {
    for (const n of [1, 2, 3, 4]) fireEvent.click(box(n));
    fireEvent.click(box(3));
    expect((await applyNightly(3)).map(([url]) => url)).toEqual(['/scripts/s1', '/scripts/s2', '/scripts/s4']);
  });
});

describe('one tick for all scripts', () => {
  it('ticks all, shows the mixed state and clears', async () => {
    fireEvent.click(box(1));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(all()).toBeChecked();
    fireEvent.click(all());
    expect(box(1)).not.toBeChecked();
  });

  it('ticks a range with Shift', async () => {
    fireEvent.click(box(2));
    fireEvent.click(box(4), { shiftKey: true });
    expect((await applyNightly(3)).map(([url]) => url)).toEqual(['/scripts/s2', '/scripts/s3', '/scripts/s4']);
  });
});

describe('the question before a tag is deleted', () => {
  const open = () => fireEvent.click(screen.getAllByTitle('Delete tag')[1]!);

  it('names the tag and on how many scripts it is', () => {
    open();
    const dialog = screen.getByRole('dialog', { name: 'Delete Tag' });
    expect(dialog).toHaveTextContent('Patching');
    expect(dialog).toHaveTextContent('Used on 1 scripts');
    fireEvent.click(screen.getByTestId('script-tag-delete-confirm'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Patching')).toBeNull();
    expect(screen.getAllByText('Nightly').length).toBeGreaterThan(0);
  });

  it('takes the focus, closes with Escape and deletes nothing', async () => {
    const button = screen.getAllByTitle('Delete tag')[1]!;
    button.focus();
    open();
    const dialog = screen.getByRole('dialog', { name: 'Delete Tag' });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button).toHaveFocus();
    expect(screen.getAllByText('Patching').length).toBeGreaterThan(0);
  });
});
