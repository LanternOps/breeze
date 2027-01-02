import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiModelsSnapshotDto } from '@breeze/shared';
import { GATEWAY_CONNECTION, GW, jsonRes } from './testFixtures';
import { OFF, offeringRow, snapWith } from './offeringFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import PartnerAiModelsTab from './PartnerAiModelsTab';

const OTHER = '88888888-8888-4888-8888-888888888888';
const snapshot = (name: string, updatedAt: string): AiModelsSnapshotDto => ({
  ...snapWith([
    offeringRow({ id: OFF, connectionId: GW, funding: 'partner_key', displayName: name, displayNameOverride: name, updatedAt }),
    offeringRow({ id: OTHER, connectionId: GW, funding: 'partner_key', displayName: 'Other model' }),
  ]),
  connections: [{ ...GATEWAY_CONNECTION, name, updatedAt }],
});

/** The reads of the tab, answered by the test; everything else succeeds. */
let reads: Array<(res: Response) => Promise<void>>;
beforeEach(() => {
  reads = [];
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (url === '/ai/models' && !init?.method
    ? new Promise((resolve) => { reads.push((res) => act(async () => { resolve(res); })); })
    : Promise.resolve(jsonRes({ id: OFF }))));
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
});
