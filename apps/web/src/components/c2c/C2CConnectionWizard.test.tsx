import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import C2CConnectionWizard from './C2CConnectionWizard';

const fetchMock = vi.mocked(fetchWithAuth);

describe('C2CConnectionWizard (Cloud Backup, a hidden feature)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ platformAppAvailable: false }),
    } as unknown as Response);
  });

  it('not previewed: renders nothing and never requests the c2c API', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { container } = render(<C2CConnectionWizard onClose={vi.fn()} onComplete={vi.fn()} />);

    expect(container.innerHTML).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('previewed: mounts and checks the platform app configuration', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    render(<C2CConnectionWizard onClose={vi.fn()} onComplete={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/c2c/m365/config'));
  });
});
