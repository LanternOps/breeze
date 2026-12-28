import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { contextMock, captureMock } = vi.hoisted(() => ({ contextMock: vi.fn(), captureMock: vi.fn() }));
vi.mock('../../db', () => ({
  db: {},
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: contextMock,
}));
vi.mock('../sentry', () => ({ captureException: captureMock }));

import {
  readTokenLimitField,
  recordTokenLimitField,
  settledTokenLimitFieldWrites,
  TOKEN_LIMIT_FIELD_READ_TIMEOUT_MS,
} from './tokenLimitFieldStore';

const key = { connectionId: 'c', configVersion: 1, model: 'qwen' };

describe('token limit field store failures (#13800)', () => {
  beforeEach(() => { contextMock.mockReset(); captureMock.mockReset(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a failed read answers null and is reported', async () => {
    contextMock.mockRejectedValue(new Error('database down'));
    await expect(readTokenLimitField(key)).resolves.toBeNull();
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('a read that does not answer in time is given up on', async () => {
    vi.useFakeTimers();
    contextMock.mockReturnValue(new Promise(() => {}));
    const read = readTokenLimitField(key);
    await vi.advanceTimersByTimeAsync(TOKEN_LIMIT_FIELD_READ_TIMEOUT_MS);
    await expect(read).resolves.toBeNull();
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('a failed write never throws and tells the caller', async () => {
    contextMock.mockRejectedValue(new Error('database down'));
    const onFailure = vi.fn();
    recordTokenLimitField(key, 'max_completion_tokens', onFailure);
    await settledTokenLimitFieldWrites();
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(captureMock).toHaveBeenCalledTimes(1);
  });
});
