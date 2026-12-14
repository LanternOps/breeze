import { beforeEach, describe, expect, it, vi } from 'vitest';

// #13240 W03: PATCH /orgs/partners/me refuses a tray icon with 400 and one of
// four codes; each gets its own message, not the generic save failure.
const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: mocks.fetchWithAuth }));
vi.mock('../../shared/Toast', () => ({ showToast: mocks.showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { runPartnerSave } from './usePartnersMeUnit';
import { ActionError } from '@/lib/runAction';

const reply = (code: string) =>
  new Response(JSON.stringify({ error: 'Tray icon must be a square PNG from 64 to 1024 pixels per side and at most 64 KiB', code }), {
    status: 400,
    headers: { 'Content-Type': 'application/json' },
  });

describe('a refused tray icon names the reason', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['not_png', 'The tray icon must be a PNG file.'],
    ['not_square', 'The tray icon must be square: the same width and height.'],
    ['too_small', 'The tray icon must be at least 64 × 64 px.'],
    ['too_large', 'The tray icon must be at most 1,024 × 1,024 px and 64 KB.'],
  ])('%s', async (code, message) => {
    mocks.fetchWithAuth.mockResolvedValue(reply(code));
    const err = await runPartnerSave({ settings: { branding: { trayIconUrl: 'data:image/png;base64,AAAA' } } }, { onUnauthorized: vi.fn() }).catch(e => e);
    expect(err).toBeInstanceOf(ActionError);
    expect(mocks.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message }));
  });
});
