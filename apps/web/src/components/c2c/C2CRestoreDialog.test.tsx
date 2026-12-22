import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import C2CRestoreDialog from './C2CRestoreDialog';

const fetchMock = vi.mocked(fetchWithAuth);

describe('C2CRestoreDialog (Cloud Backup, a hidden feature)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ data: [] }),
    } as unknown as Response);
  });

  it('not previewed: renders nothing and never requests the c2c API', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { baseElement } = render(<C2CRestoreDialog items={[]} onClose={vi.fn()} onComplete={vi.fn()} />);

    expect(baseElement.querySelector('[role="dialog"]')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('previewed: mounts and loads connections and items', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    render(<C2CRestoreDialog items={[]} onClose={vi.fn()} onComplete={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/c2c/connections'));
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/c2c/items?'))).toBe(true);
  });
});
