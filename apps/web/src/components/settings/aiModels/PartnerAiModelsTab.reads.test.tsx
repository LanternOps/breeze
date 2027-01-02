import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiModelsSnapshotDto } from '@breeze/shared';
import { jsonRes, SNAPSHOT } from './testFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./ModelsCard', () => ({ default: () => null }));
vi.mock('./FeatureDefaultsCard', () => ({ default: () => null }));

/** What the last read after a save answered: true when the list on screen is the newest. */
let results: boolean[] = [];
vi.mock('./ConnectionsCard', () => ({
  default: ({ snapshot, onChanged, onPoll }: { snapshot: AiModelsSnapshotDto; onChanged: () => Promise<boolean>; onPoll: () => Promise<void> }) => (
    <div>
      <span data-testid="name">{snapshot.connections[1].name}</span>
      <input aria-label="typed" defaultValue="" />
      <button onClick={() => { void onChanged().then((ok) => results.push(ok)); }}>saved</button>
      <button onClick={() => { void onPoll(); }}>poll</button>
    </div>
  ),
}));

import PartnerAiModelsTab from './PartnerAiModelsTab';

const named = (name: string) => jsonRes({ ...SNAPSHOT, connections: [SNAPSHOT.connections[0], { ...SNAPSHOT.connections[1], name }] });
/** An answer that the test gives when it wants to. */
function held() {
  let answer!: (res: Response) => void;
  fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
  return async (res: Response) => { await act(async () => { answer(res); }); };
}

beforeEach(() => { fetchWithAuth.mockReset(); results = []; });

async function open() {
  fetchWithAuth.mockResolvedValueOnce(named('first'));
  render(<PartnerAiModelsTab />);
  await screen.findByText('first');
}

describe('the reads of the AI models tab', () => {
  it('a read that fails after a save keeps the list and what is being typed, and says so', async () => {
    await open();
    fireEvent.change(screen.getByLabelText('typed'), { target: { value: 'half a sentence' } });
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'x' }, 500));
    fireEvent.click(screen.getByText('saved'));
    expect(await screen.findByRole('alert')).toBe(screen.getByTestId('ai-models-load-error'));
    expect(screen.getByLabelText('typed')).toHaveValue('half a sentence');
    expect(screen.getByTestId('name')).toHaveTextContent('first');
    await waitFor(() => expect(results).toEqual([false]));

    fetchWithAuth.mockResolvedValueOnce(named('second'));
    fireEvent.click(screen.getByTestId('ai-models-retry'));
    await screen.findByText('second');
    expect(screen.queryByTestId('ai-models-load-error')).toBeNull();
    expect(screen.getByLabelText('typed')).toHaveValue('half a sentence');
  });

  it('an older answer never replaces a newer one, and ends as the newer one does', async () => {
    await open();
    const older = held();
    fireEvent.click(screen.getByText('saved'));
    const newer = held();
    fireEvent.click(screen.getByText('saved'));
    await newer(named('newest'));
    await older(named('old'));
    expect(screen.getByTestId('name')).toHaveTextContent('newest');
    await waitFor(() => expect(results).toEqual([true, true]));
  });

  it('a poll that began before a save does not bring the old list back', async () => {
    await open();
    const poll = held();
    fireEvent.click(screen.getByText('poll'));
    fetchWithAuth.mockResolvedValueOnce(named('saved name'));
    fireEvent.click(screen.getByText('saved'));
    await screen.findByText('saved name');
    await poll(named('first'));
    expect(screen.getByTestId('name')).toHaveTextContent('saved name');
  });
});
