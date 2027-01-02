import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiModelsSnapshotDto } from '@breeze/shared';
import { GATEWAY_CONNECTION, GW, jsonRes } from './testFixtures';
import { OFF, offeringRow, snapWith } from './offeringFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import PartnerAiModelsTab from './PartnerAiModelsTab';
import { JOB_POLL_INTERVAL_MS } from './useJobPoll';

const OTHER = '88888888-8888-4888-8888-888888888888';
const snapshot = (name: string, updatedAt: string): AiModelsSnapshotDto => ({
  ...snapWith([
    offeringRow({ id: OFF, connectionId: GW, funding: 'partner_key', displayName: name, displayNameOverride: name, updatedAt }),
    offeringRow({ id: OTHER, connectionId: GW, funding: 'partner_key', displayName: 'Other model' }),
  ]),
  connections: [{ ...GATEWAY_CONNECTION, name }],
});

/** The reads of the tab, answered by the test; everything else succeeds. */
let reads: Array<(res: Response) => Promise<void>>;
beforeEach(() => {
  reads = [];
  showToast.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (url === '/ai/models' && !init?.method
    ? new Promise((resolve) => { reads.push((res) => act(async () => { resolve(res); })); })
    : Promise.resolve(jsonRes({ id: OFF, unavailableSurfaces: [], affectedOrgOverrides: [] }))));
});

/** Read, renamed, and the read after the save failed. */
async function renamed(edit: string, field: string, save: string) {
  render(<PartnerAiModelsTab />);
  await reads[0]!(jsonRes(snapshot('Old name', '2026-10-01T00:00:00.000Z')));
  fireEvent.click(screen.getByTestId(edit));
  fireEvent.change(screen.getByTestId(field), { target: { value: 'New name' } });
  fireEvent.click(screen.getByTestId(save));
  await waitFor(() => expect(reads).toHaveLength(2));
  await reads[1]!(jsonRes({ error: 'x' }, 500));
}

describe('Retry after the read that follows a save failed', () => {
  it('a saved model opens once Retry has read it, with what was saved', async () => {
    await renamed(`ai-offering-edit-${OFF}`, 'ai-offering-display-name', 'ai-offering-save');
    fireEvent.click(screen.getByTestId('ai-models-retry'));
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
    await act(async () => {});
    expect(screen.queryByTestId('ai-offering-drawer')).toBeNull();
    await reads[2]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
    expect(screen.getByTestId('ai-offering-display-name')).toHaveValue('New name');
    expect(screen.getByTestId('ai-offering-save')).toBeDisabled();
  });

  it('another model opens at once while Retry reads', async () => {
    await renamed(`ai-offering-edit-${OFF}`, 'ai-offering-display-name', 'ai-offering-save');
    fireEvent.click(screen.getByTestId('ai-models-retry'));
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OTHER}`));
    expect(screen.getByTestId('ai-offering-drawer')).toBeInTheDocument();
  });

  it('a Retry that fails as well opens nothing by itself, and the next one still counts', async () => {
    await renamed(`ai-offering-edit-${OFF}`, 'ai-offering-display-name', 'ai-offering-save');
    fireEvent.click(screen.getByTestId('ai-models-retry'));
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
    await reads[2]!(jsonRes({ error: 'x' }, 500));
    expect(screen.queryByTestId('ai-offering-drawer')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-models-retry'));
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
    await act(async () => {});
    expect(screen.queryByTestId('ai-offering-drawer')).toBeNull();
    await reads[3]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
    expect(screen.getByTestId('ai-offering-display-name')).toHaveValue('New name');
  });

  it('a saved connection opens once Retry has read it, with what was saved', async () => {
    await renamed(`ai-connection-edit-${GW}`, 'ai-connection-openai-name', 'ai-connection-save');
    fireEvent.click(screen.getByTestId('ai-models-retry'));
    fireEvent.click(screen.getByTestId(`ai-connection-edit-${GW}`));
    await act(async () => {});
    expect(screen.queryByTestId('ai-connection-openai-name')).toBeNull();
    await reads[2]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
    expect(screen.getByTestId('ai-connection-openai-name')).toHaveValue('New name');
  });

  it.each([
    ['model', `ai-offering-edit-${OFF}`, 'ai-offering-display-name', 'ai-offering-save'],
    ['connection', `ai-connection-edit-${GW}`, 'ai-connection-openai-name', 'ai-connection-save'],
  ])('Edit of the saved %s before Retry says that it was not read again, and opens no old values', async (_name, edit, field, save) => {
    await renamed(edit, field, save);
    showToast.mockClear();
    fireEvent.click(screen.getByTestId(edit));
    expect(screen.queryByTestId(field)).toBeNull();
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/could not be read again/) });
  });
});

describe('another read that works after the one that failed', () => {
  const edit = `ai-connection-edit-${GW}`;
  const field = 'ai-connection-openai-name';
  afterEach(() => { vi.useRealTimers(); });

  it('after a change of the residency switch: the saved row opens again', async () => {
    await renamed(edit, field, 'ai-connection-save');
    fireEvent.click(screen.getByTestId('ai-residency-switch'));
    await waitFor(() => expect(reads).toHaveLength(3));
    await reads[2]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
    fireEvent.click(screen.getByTestId(edit));
    expect(screen.getByTestId(field)).toHaveValue('New name');
  });

  it('in the background, which takes the message and its Retry away: the saved row opens again', async () => {
    await renamed(edit, field, 'ai-connection-save');
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OTHER}`));
    await act(async () => { fireEvent.click(screen.getByTestId('ai-offering-verify')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(JOB_POLL_INTERVAL_MS); });
    expect(reads).toHaveLength(3);
    await reads[2]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
    expect(screen.queryByTestId('ai-models-retry')).toBeNull();
    fireEvent.click(screen.getByTestId(edit));
    expect(screen.getByTestId(field)).toHaveValue('New name');
  });
});
