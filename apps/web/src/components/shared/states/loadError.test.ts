import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '@/lib/httpError';
import { ActionError } from '@/lib/runAction';
import { AuthRefreshUnavailableError, AuthSessionExpiredError, AuthThrottledError } from '@/stores/auth';
import { loadErrorFromStatus, loadErrorFromThrown } from './loadError';

describe('loadErrorFromStatus', () => {
  it('maps 403 to forbidden and 404 to not found', () => {
    expect(loadErrorFromStatus(403)).toEqual({ kind: 'forbidden', retryable: false });
    expect(loadErrorFromStatus(404)).toEqual({ kind: 'notFound', retryable: false });
  });

  it.each([500, 502, 503, 429])('marks %i as retryable', (status) => {
    expect(loadErrorFromStatus(status)).toEqual({ kind: 'error', retryable: true });
  });

  it.each([408, 504])('marks %i as a retryable timeout', (status) => {
    expect(loadErrorFromStatus(status)).toEqual({ kind: 'timeout', retryable: true });
  });

  it("reads the API's own query timeout, sent as a 503, as a timeout", () => {
    expect(loadErrorFromStatus(503, { error: 'The list took too long', code: 'LIST_QUERY_TIMEOUT' })).toEqual({
      kind: 'timeout',
      message: 'The list took too long',
      retryable: true,
    });
  });

  it("reads the API's general statement timeout, sent as a 503, as a timeout", () => {
    expect(
      loadErrorFromStatus(503, { error: 'The request took too long to complete', code: 'DB_STATEMENT_TIMEOUT' }),
    ).toEqual({ kind: 'timeout', message: 'The request took too long to complete', retryable: true });
  });

  it('reads a 503 with any other code as an outage', () => {
    expect(loadErrorFromStatus(503, { code: 'SERVER_BUSY' })).toEqual({ kind: 'error', retryable: true });
  });

  it.each([400, 409, 422])('marks a %i as not retryable', (status) => {
    expect(loadErrorFromStatus(status)).toEqual({ kind: 'error', retryable: false });
  });

  it('gives nothing for a 401', () => {
    expect(loadErrorFromStatus(401, { error: 'Unauthorized' })).toBeNull();
  });

  it("carries the server's message, and none when the body has none", () => {
    expect(loadErrorFromStatus(500, { error: 'The queue is busy' })?.message).toBe('The queue is busy');
    expect(loadErrorFromStatus(500, { nothing: true })).not.toHaveProperty('message');
    expect(loadErrorFromStatus(500, null)).not.toHaveProperty('message');
  });
});

describe('loadErrorFromThrown', () => {
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('marks a network failure as retryable, without the browser text, and leaves a trace', () => {
    const err = new TypeError('Failed to fetch');
    expect(loadErrorFromThrown(err)).toEqual({ kind: 'error', retryable: true });
    expect(console.error).toHaveBeenCalledWith(expect.any(String), err);
  });

  it('marks a timeout as a retryable timeout', () => {
    expect(loadErrorFromThrown(new DOMException('signal timed out', 'TimeoutError'))).toEqual({
      kind: 'timeout',
      retryable: true,
    });
  });

  it('gives nothing for an aborted request', () => {
    expect(loadErrorFromThrown(new DOMException('Aborted', 'AbortError'))).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([
    [403, { kind: 'forbidden', retryable: false }],
    [404, { kind: 'notFound', retryable: false }],
    [400, { kind: 'error', retryable: false }],
    [500, { kind: 'error', retryable: true }],
    [504, { kind: 'timeout', retryable: true }],
  ])('classifies a thrown HttpError %i like the response', (status, expected) => {
    expect(loadErrorFromThrown(new HttpError(status, 'Status text'))).toEqual(expected);
  });

  it('gives nothing for a thrown 401 or an expired session', () => {
    expect(loadErrorFromThrown(new HttpError(401, 'Unauthorized'))).toBeNull();
    expect(loadErrorFromThrown(new AuthSessionExpiredError())).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('keeps Retry for a session that could not be renewed just now', () => {
    expect(loadErrorFromThrown(new AuthRefreshUnavailableError())).toEqual({ kind: 'error', retryable: true });
    expect(loadErrorFromThrown(new AuthThrottledError(0))).toEqual({ kind: 'error', retryable: true });
  });

  it("reads the server's message and code from an error that carries the body", () => {
    const body = { error: 'Unknown filter field', code: 'INVALID' };
    expect(loadErrorFromThrown(new ActionError('Unknown filter field', 400, 'INVALID', body))).toEqual({
      kind: 'error',
      message: 'Unknown filter field',
      retryable: false,
    });
    expect(loadErrorFromThrown(new ActionError('Too long', 503, 'DB_STATEMENT_TIMEOUT'))?.kind).toBe('timeout');
  });

  it('reads a status that is no failed response as a failure of the read', () => {
    expect(loadErrorFromThrown(new ActionError('Offline', 0))).toEqual({ kind: 'error', retryable: true });
    expect(loadErrorFromThrown(Object.assign(new Error('Not a page'), { status: 200 }))).toEqual({
      kind: 'error',
      retryable: true,
    });
  });

  it('passes its own result through unchanged, the null included', () => {
    for (const status of [400, 403, 404, 500, 504]) {
      const own = loadErrorFromStatus(status, { error: 'From the server' });
      expect(loadErrorFromThrown(own)).toBe(own);
    }
    expect(loadErrorFromThrown(null)).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
  });
});

it('keeps the code of a refusal and of nothing else', () => {
  expect(loadErrorFromStatus(403, { code: 'MFA_REQUIRED' })).toEqual({ kind: 'forbidden', retryable: false, code: 'MFA_REQUIRED' });
  expect(loadErrorFromStatus(403, { code: 7 })).toEqual({ kind: 'forbidden', retryable: false });
  expect(loadErrorFromStatus(500, { code: 'X' })).toEqual({ kind: 'error', retryable: true });
});
