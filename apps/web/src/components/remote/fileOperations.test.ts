import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import {
  UnverifiedOperationError,
  isUnverifiedWrite,
  purgeTrash,
  restoreFromTrash,
  uploadFile,
  summarizeBulkResults,
  type FileOpResult,
} from './fileOperations';

const mockFetch = vi.fn();

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => mockFetch(...args),
}));

describe('purgeTrash', () => {
  it('says so when the whole trash is meant, and never with an empty list', async () => {
    mockFetch.mockImplementation(async () => new Response('{"success":true}'));
    await purgeTrash('d', 'all', 'not known');
    await purgeTrash('d', ['1'], 'not known');
    expect(mockFetch.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([{ purgeAll: true }, { trashIds: ['1'] }]);
    mockFetch.mockReset();
  });
});

describe('UnverifiedOperationError', () => {
  it('has name "UnverifiedOperationError"', () => {
    const err = new UnverifiedOperationError('boom');
    expect(err.name).toBe('UnverifiedOperationError');
    expect(err.message).toBe('boom');
    expect(err.unverified).toBe(true);
  });

  it('is catchable via instanceof', () => {
    try {
      throw new UnverifiedOperationError('boom');
    } catch (err) {
      expect(err instanceof UnverifiedOperationError).toBe(true);
      expect(err instanceof Error).toBe(true);
    }
  });
});

describe('uploadFile', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves with data on 200', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { path: '/tmp/x', size: 42 } }),
    });

    const result = await uploadFile('dev-1', { path: '/tmp/x', content: 'Zm9v', encoding: 'base64' });
    expect(result).toEqual({ path: '/tmp/x', size: 42 });
  });

  it('throws UnverifiedOperationError when server returns unverified: true', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'refresh to verify', unverified: true }),
    });

    await expect(
      uploadFile('dev-1', { path: '/tmp/x', content: 'Zm9v', encoding: 'base64' }),
    ).rejects.toBeInstanceOf(UnverifiedOperationError);
  });

  it('throws plain Error on a non-unverified failure', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'permission denied' }),
    });

    await expect(
      uploadFile('dev-1', { path: '/tmp/x', content: 'Zm9v', encoding: 'base64' }),
    ).rejects.toThrow(/permission denied/);
  });

  it('falls back to generic message when JSON parse fails', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => {
        throw new Error('bad json');
      },
    });

    await expect(
      uploadFile('dev-1', { path: '/tmp/x', content: 'Zm9v', encoding: 'base64' }),
    ).rejects.toThrow(/Failed to upload/);
  });
});

describe('a write whose outcome nobody knows', () => {
  const answer = (status: number, body: string) => new Response(body, { status });

  it.each([
    [0, undefined, true],
    [500, { error: 'Internal Server Error' }, true],
    [502, undefined, true],
    [503, { code: 'agent_timeout', unverified: true }, true],
    [500, { code: 'agent_execution_failed' }, false],
    [503, { code: 'DB_POOL_SATURATED' }, false],
    [409, { error: 'conflict' }, false],
  ])('status %s with %j: %s', (status, body, unknown) => {
    expect(isUnverifiedWrite(status, body)).toBe(unknown);
  });

  const writes = {
    upload: () => uploadFile('d', { path: '/x', content: '' }, { unknown: 'not known' }),
    restore: () => restoreFromTrash('d', ['1'], 'not known'),
    purge: () => purgeTrash('d', ['1'], 'not known'),
  };
  describe.each(Object.keys(writes) as Array<keyof typeof writes>)('%s', (name) => {
    it('is unverified after a server error without a code, and after no answer', async () => {
      for (const reply of [
        async () => answer(500, '{"error":"Internal Server Error"}'),
        async () => answer(502, '<html>'),
        async () => { throw new TypeError('network down'); },
      ]) {
        mockFetch.mockImplementationOnce(reply);
        const error = await writes[name]().catch((err: unknown) => err);
        expect(error).toBeInstanceOf(UnverifiedOperationError);
        expect((error as Error).message).toBe('not known');
      }
    });

    it('is a failure when the API says so with its code', async () => {
      mockFetch.mockResolvedValueOnce(answer(500, '{"error":"disk full","code":"agent_execution_failed"}'));
      const error = await writes[name]().catch((err: unknown) => err);
      expect(error).not.toBeInstanceOf(UnverifiedOperationError);
      expect((error as Error).message).toBe('disk full');
    });
  });

  it('a cancelled upload stays a cancel', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    await expect(writes.upload()).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('summarizeBulkResults', () => {
  const ok = (path: string): FileOpResult => ({ path, status: 'success' });
  const fail = (path: string): FileOpResult => ({ path, status: 'failure', error: 'boom' });
  const unv = (path: string): FileOpResult => ({
    path,
    status: 'failure',
    error: 'timed out',
    unverified: true,
  });

  it('returns success outcome when all items succeeded', () => {
    expect(summarizeBulkResults([ok('a'), ok('b')])).toEqual({ result: 'success', failed: 0, unverified: 0 });
  });

  it('returns failure outcome when all items hard-failed', () => {
    const out = summarizeBulkResults([fail('a'), fail('b')]);
    expect(out.result).toBe('failure');
    expect(out).toMatchObject({ failed: 2, unverified: 0 });
  });

  it('returns unverified outcome when all failed items are unverified', () => {
    const out = summarizeBulkResults([unv('a'), unv('b')]);
    expect(out.result).toBe('unverified');
    expect(out).toMatchObject({ failed: 0, unverified: 2 });
  });

  it('returns failure outcome on a mix of fail + unverified, with both counts', () => {
    const out = summarizeBulkResults([fail('a'), unv('b'), unv('c')]);
    expect(out.result).toBe('failure');
    expect(out).toMatchObject({ failed: 1, unverified: 2 });
  });

  it('returns unverified outcome on success + unverified mix', () => {
    const out = summarizeBulkResults([ok('a'), unv('b')]);
    expect(out.result).toBe('unverified');
    expect(out).toMatchObject({ failed: 0, unverified: 1 });
  });
});

describe('uploadFile in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says in that language that the upload failed when the device gives no reason', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 400 }));
    await expect(uploadFile('d', { path: '/tmp/a', content: '' }, { unknown: '?' })).rejects.toThrow(i18n.t('remote:fileManager.errors.upload'));
    expect(i18n.t('remote:fileManager.errors.upload')).not.toBe('Failed to upload');
  });
});
