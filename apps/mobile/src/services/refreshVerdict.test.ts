import { describe, expect, it } from 'vitest';
import {
  classifyRefreshFailure,
  classifyRefreshStatus,
  REFRESH_UNAVAILABLE_CODE,
  refreshUnavailableResponse,
  revalidationDelayMs,
} from './refreshVerdict';

// Shaped like services/api.ts ApiError (matched by name), without importing
// api.ts, which drags react-native into this pure suite.
class ApiError extends Error {
  code?: string;
  statusCode?: number;
  constructor(p: { message: string; code?: string; statusCode?: number }) {
    super(p.message);
    this.name = 'ApiError';
    this.code = p.code;
    this.statusCode = p.statusCode;
  }
}

describe('classifyRefreshStatus (#13507)', () => {
  const table: Array<[number | null, ReturnType<typeof classifyRefreshStatus>]> = [
    [200, 'refreshed'],
    [401, 'refused'],
    [403, 'refused'],
    [400, 'refused'],
    [404, 'refused'],
    [408, 'no_verdict'],
    [409, 'no_verdict'],
    [425, 'no_verdict'],
    [429, 'no_verdict'],
    [500, 'no_verdict'],
    [502, 'no_verdict'],
    [503, 'no_verdict'],
    [504, 'no_verdict'],
    [null, 'no_verdict'],
  ];
  it.each(table)('status %s -> %s', (status, verdict) => {
    expect(classifyRefreshStatus(status)).toBe(verdict);
  });
});

describe('classifyRefreshFailure', () => {
  it.each([
    ['a 503', new ApiError({ message: 'Service temporarily unavailable', statusCode: 503 }), 'no_verdict'],
    ['a 429', new ApiError({ message: 'Too many', statusCode: 429 }), 'no_verdict'],
    ['a 401', new ApiError({ message: 'Invalid refresh token', statusCode: 401 }), 'refused'],
    ['a 403', new ApiError({ message: 'Forbidden', statusCode: 403 }), 'refused'],
    ['a 200 without a token', new ApiError({ message: 'Failed to refresh token' }), 'refused'],
    ['a superseded session', new ApiError({ message: 'x', code: 'session_superseded' }), 'superseded'],
    ['a network failure', new TypeError('Network request failed'), 'no_verdict'],
    ['a timeout', Object.assign(new Error('timed out'), { name: 'AbortError' }), 'no_verdict'],
  ] as const)('%s -> %s', (_label, error, verdict) => {
    expect(classifyRefreshFailure(error)).toBe(verdict);
  });
});

describe('refreshUnavailableResponse', () => {
  it('is a 503 carrying the code and a temporary message', async () => {
    const res = refreshUnavailableResponse();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe(REFRESH_UNAVAILABLE_CODE);
    expect(body.error).toMatch(/still signed in/i);
  });
});

describe('revalidationDelayMs', () => {
  it('doubles from one second and is capped at thirty seconds', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(revalidationDelayMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });
});
