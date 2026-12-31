import { expect, it, vi, beforeEach } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, handleSessionExpired: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast }));

import { formatSeconds } from './flowRunFormat';
import { updateFlowDraft } from './api';

beforeEach(() => showToast.mockReset());

it('says a limit in the largest unit that holds it whole', () => {
  expect([3600, 7200, 300, 90, 0].map(formatSeconds)).toEqual(['1 hour', '2 hours', '5 minutes', '90 seconds', '0 seconds']);
});

it.each([['draft', 'Draft saved'], ['disabled', 'Flow saved'], ['enabled', 'Flow saved']])('a saved flow that is %s: "%s"', async (status, message) => {
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ flow: { id: 'f1', status }, issues: [], warnings: [] }) });
  await updateFlowDraft('f1', {} as never);
  expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message }));
});
