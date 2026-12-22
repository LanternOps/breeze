import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
});
