import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceOption } from '@breeze/shared';
import { DeviceConditionPicker } from './DeviceConditionPicker';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const OTHER = '9a8b7c6d-1111-4222-8333-444455557777';
const OPTIONS = [
  { id: '9a8b7c6d-1111-4222-8333-444455556666', hostname: 'web-01', displayName: null },
  { id: OTHER, hostname: 'web-02', displayName: null },
] as unknown as DeviceOption[];
const fetchMock = vi.mocked(fetchWithAuth);

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: OPTIONS, page: { nextCursor: null, returned: 2, total: 2, hasMore: false } }), { status: 200 }));
});

describe('DeviceConditionPicker', () => {
  it('changes nothing until a device is chosen, and then hands on its id', async () => {
    const onChange = vi.fn();
    render(<DeviceConditionPicker value="" onChange={onChange} />);
    const second = await screen.findByTestId(`device-condition-picker-option-${OTHER}`);
    fireEvent.change(screen.getByTestId('device-condition-picker-search'), { target: { value: 'web' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(second);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it('says that the devices could not be read, and tries again', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    render(<DeviceConditionPicker value="" onChange={vi.fn()} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const before = fetchMock.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });
});
