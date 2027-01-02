import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { ListOptionsOrgContext } from '../devices/listOptionsOrg';
import { EVERY_ORGANIZATION } from '../../lib/deviceList/optionsOrg';
import { SoftwareNameInput } from './SoftwareNameInput';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ data: ['Google Chrome'] }) } as unknown as Response);
});

describe('the names that the field offers', () => {
  it.each([
    ['org-a', { orgIdOverride: 'org-a' }],
    [EVERY_ORGANIZATION, { orgIdOverride: null }],
    [null, {}],
  ])('are read for the list of %s', async (orgId, init) => {
    render(
      <ListOptionsOrgContext.Provider value={orgId}>
        <SoftwareNameInput aria-label="Name" />
      </ListOptionsOrgContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'chro' } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/software-inventory/names?q=chro', { signal: expect.any(AbortSignal), ...init });
    await waitFor(() => expect(document.querySelector('datalist option')).toHaveValue('Google Chrome'));
  });
});
