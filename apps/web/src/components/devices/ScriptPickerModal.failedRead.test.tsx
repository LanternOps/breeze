import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

import ScriptPickerModal from './ScriptPickerModal';
import { fetchWithAuth } from '../../stores/auth';

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const SCRIPT = { id: 's1', name: 'Clean temp', language: 'bash', category: 'General', osTypes: ['linux'] };
const open = () => render(<ScriptPickerModal isOpen onClose={vi.fn()} onSelect={vi.fn()} />);

describe('ScriptPickerModal when the scripts cannot be read', () => {
  beforeEach(() => {
    request.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(json({}, 500))],
  ])('%s is said with Retry, without "0 script(s)", and Retry shows the scripts', async (_name, fail) => {
    request.mockImplementationOnce(fail);
    open();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load scripts');
    expect(screen.queryByText('No scripts available')).toBeNull();
    expect(screen.queryByText('0 script(s) available')).toBeNull();

    request.mockResolvedValueOnce(json({ data: [SCRIPT], pagination: { page: 1, limit: 100, total: 1 } }));
    fireEvent.click(retry);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(await screen.findByTestId('script-picker-row-s1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    request.mockResolvedValue(json({ error: 'Forbidden' }, 403));
    open();
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
