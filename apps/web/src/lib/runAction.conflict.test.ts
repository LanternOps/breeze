import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.fn();
vi.mock('../components/shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import { i18n } from './i18n';
import { runAction } from './runAction';

const refuse = (body: unknown, status = 409, friendly?: (code: string, message: string) => string | undefined) =>
  runAction({
    request: async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
    errorFallback: 'Failed to save',
    friendly,
  });

describe('runAction: a 409 with the shared code CONFLICT', () => {
  beforeEach(() => showToast.mockReset());

  it('shows what the server wrote for people', async () => {
    const error = 'That inbound address is already taken';
    await expect(refuse({ code: 'CONFLICT', error })).rejects.toMatchObject({ message: error, status: 409, code: 'CONFLICT' });
    expect(showToast).toHaveBeenCalledWith({ message: error, type: 'error' });
  });

  it.each([
    ['a token', { code: 'CONFLICT', error: 'sync_in_progress' }],
    ['a database error', { code: 'CONFLICT', error: 'Failed: duplicate key value violates unique constraint' }],
    ['no text at all', { code: 'CONFLICT' }],
  ])('shows the translated text for %s', async (_what, body) => {
    const translated = i18n.t('errors:CONFLICT');
    expect(translated).not.toBe('errors:CONFLICT');
    await expect(refuse(body)).rejects.toMatchObject({ message: translated });
    expect(showToast).toHaveBeenCalledWith({ message: translated, type: 'error' });
  });

  it('leaves the other shared codes to their translation', async () => {
    await expect(refuse({ code: 'NOT_FOUND', error: 'That record is not here any more' }, 404))
      .rejects.toMatchObject({ message: i18n.t('errors:NOT_FOUND') });
  });

  it('a text of the caller still wins', async () => {
    await expect(refuse({ code: 'CONFLICT', error: 'That name is already in use' }, 409, () => 'Mine'))
      .rejects.toMatchObject({ message: 'Mine' });
  });
});
