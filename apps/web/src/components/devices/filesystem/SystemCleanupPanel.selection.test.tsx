import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import SystemCleanupPanel from './SystemCleanupPanel';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const action = (id: string, extra: object = {}) => ({
  id, label: `Action ${id}`, description: '', os: 'windows', available: true, estimateKnown: false, riskFlags: [], affectsVolumes: [], ...extra,
});
const sub = (id: string) => ({ id, label: `Action ${id}`, estimateKnown: false, riskFlags: [] });
const ACTIONS = [
  action('a'),
  action('disk', { subActions: [sub('disk:1'), sub('disk:2')] }),
  action('gone', { available: false, unavailableReason: 'Not on this device' }),
  action('z'),
];
let catalogActions = ACTIONS;

const box = (id: string) => screen.getByTestId(`system-cleanup-check-${id}`);
const all = () => screen.getByTestId('system-cleanup-select-all') as HTMLInputElement;
const LEAVES = ['a', 'disk:1', 'disk:2', 'gone', 'z'];
const ticked = () => LEAVES.filter((id) => (screen.queryByTestId(`system-cleanup-check-${id}`) as HTMLInputElement | null)?.checked);

async function readActions() {
  fireEvent.click(screen.getByTestId('system-cleanup-check'));
  await waitFor(() => expect(screen.getByTestId('system-cleanup-check')).not.toHaveAttribute('aria-disabled'));
}

async function runTicked(): Promise<string[]> {
  const expected = ticked();
  fireEvent.click(screen.getByTestId('system-cleanup-run'));
  expect(await screen.findByTestId('system-cleanup-confirm-dialog')).toHaveTextContent(new RegExp(`\\b${expected.length}\\b`));
  fireEvent.click(screen.getByTestId('system-cleanup-confirm'));
  const runs = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/system-cleanup/run'));
  await waitFor(() => expect(runs()).toHaveLength(1));
  const { actionIds } = JSON.parse(String(runs()[0]![1]?.body)) as { actionIds: string[] };
  expect(actionIds).toEqual(expected);
  return actionIds;
}

beforeEach(async () => {
  vi.clearAllMocks();
  catalogActions = ACTIONS;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/list') && init?.method === 'POST') return json({ data: { commandId: 'cmd' } });
    if (url.endsWith('/list/cmd')) return json({ data: { status: 'completed', catalog: { catalogVersion: 1, volumesBefore: [], actions: catalogActions } } });
    return json({ error: 'offline' }, 500);
  });
  render(<SystemCleanupPanel deviceId="dev-1" />);
  await readActions();
});

describe('cleanup actions that are started', () => {
  it('sends the one action that is ticked', async () => {
    fireEvent.click(box('disk:2'));
    expect(await runTicked()).toEqual(['disk:2']);
  });

  it('sends the ticked actions in the order of the list', async () => {
    for (const id of ['z', 'disk:2', 'a', 'disk:1']) fireEvent.click(box(id));
    expect(await runTicked()).toEqual(['a', 'disk:1', 'disk:2', 'z']);
  });

  it('leaves out an action whose tick was taken away again', async () => {
    fireEvent.click(box('a'));
    fireEvent.click(box('z'));
    fireEvent.click(box('a'));
    expect(await runTicked()).toEqual(['z']);
  });

  it('starts with no tick after the actions were read again', async () => {
    fireEvent.click(box('a'));
    catalogActions = [action('a', { available: false }), action('z')];
    await readActions();
    await waitFor(() => expect(box('a')).toBeDisabled());
    expect(ticked()).toEqual([]);
    expect(screen.getByTestId('system-cleanup-run')).toBeDisabled();
  });
});

describe('one tick for all actions', () => {
  it('ticks every action the device offers and no other', async () => {
    fireEvent.click(box('a'));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(all()).toBeChecked();
    expect(await runTicked()).toEqual(['a', 'disk:1', 'disk:2', 'z']);
  });

  it('ticks a range with Shift', async () => {
    fireEvent.click(box('disk:1'));
    fireEvent.click(box('z'), { shiftKey: true });
    expect(await runTicked()).toEqual(['disk:1', 'disk:2', 'z']);
  });

  it('the question names the actions that are started', async () => {
    fireEvent.click(box('a'));
    fireEvent.click(box('disk:2'));
    fireEvent.click(screen.getByTestId('system-cleanup-run'));
    const question = await screen.findByTestId('system-cleanup-confirm-dialog');
    expect(question).toHaveTextContent('Action a');
    expect(question).toHaveTextContent('Action disk:2');
    expect(question).not.toHaveTextContent('Action z');
  });
});

it('the box for all keeps saying what is ticked while the actions run', async () => {
  fireEvent.click(all());
  fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
  fireEvent.click(screen.getByTestId('system-cleanup-run'));
  fireEvent.click(await screen.findByTestId('system-cleanup-confirm'));
  await waitFor(() => expect(box('a')).toBeDisabled());
  expect(box('a')).toBeChecked();
  expect(all()).toBeDisabled();
  expect(all()).toBeChecked();
});
