/**
 * The per-statement limit for user-facing request transactions: how the
 * `DB_REQUEST_STATEMENT_TIMEOUT_MS` knob is parsed, and how a statement that
 * Postgres cancelled for running past that limit is told apart from one that
 * was cancelled on purpose (`pg_cancel_backend`, the wedged-backend reclaimer).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DB_REQUEST_STATEMENT_TIMEOUT_MS,
  getDbRequestStatementTimeoutMs,
  isStatementTimeoutError,
} from './requestStatementTimeout';

const KNOB = 'DB_REQUEST_STATEMENT_TIMEOUT_MS';
const original = process.env[KNOB];

afterEach(() => {
  if (original === undefined) delete process.env[KNOB];
  else process.env[KNOB] = original;
});

describe('getDbRequestStatementTimeoutMs', () => {
  it('defaults to 60 s when unset', () => {
    delete process.env[KNOB];
    expect(DEFAULT_DB_REQUEST_STATEMENT_TIMEOUT_MS).toBe(60_000);
    expect(getDbRequestStatementTimeoutMs()).toBe(60_000);
  });

  it('honours 0 as an explicit off', () => {
    process.env[KNOB] = '0';
    expect(getDbRequestStatementTimeoutMs()).toBe(0);
  });

  it.each(['abc', '-5', ''])('falls back to the default for %j', (raw) => {
    process.env[KNOB] = raw;
    expect(getDbRequestStatementTimeoutMs()).toBe(60_000);
  });

  it('clamps a positive value below one second up to 1000', () => {
    process.env[KNOB] = '250';
    expect(getDbRequestStatementTimeoutMs()).toBe(1_000);
  });

  it('honours an ordinary value', () => {
    process.env[KNOB] = '45000';
    expect(getDbRequestStatementTimeoutMs()).toBe(45_000);
  });

  it('caps at the largest value Postgres accepts for statement_timeout', () => {
    process.env[KNOB] = '99999999999';
    expect(getDbRequestStatementTimeoutMs()).toBe(2_147_483_647);
  });
});

/** The shape postgres.js raises: an Error carrying `code` (SQLSTATE). */
function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, severity: 'ERROR' });
}

/** The shape Drizzle raises around it: the driver error lives on `cause`. */
function wrap(inner: unknown, message = 'Failed query: select 1'): Error {
  return new Error(message, { cause: inner });
}

describe('isStatementTimeoutError', () => {
  it('matches 57014 raised by statement_timeout', () => {
    expect(isStatementTimeoutError(pgError('57014', 'canceling statement due to statement timeout'))).toBe(true);
  });

  it('matches the same error wrapped as a cause two levels deep', () => {
    const inner = pgError('57014', 'canceling statement due to statement timeout');
    expect(isStatementTimeoutError(wrap(wrap(inner)))).toBe(true);
  });

  it('does not match a cause deeper than the walk', () => {
    const inner = pgError('57014', 'canceling statement due to statement timeout');
    expect(isStatementTimeoutError(wrap(wrap(wrap(wrap(inner)))))).toBe(false);
  });

  it('does not match a 57014 cancelled by request (pg_cancel_backend, the wedged-backend reclaimer)', () => {
    expect(isStatementTimeoutError(pgError('57014', 'canceling statement due to user request'))).toBe(false);
    expect(isStatementTimeoutError(wrap(pgError('57014', 'canceling statement due to user request')))).toBe(false);
  });

  it('does not match a lock_timeout (55P03)', () => {
    expect(isStatementTimeoutError(pgError('55P03', 'canceling statement due to lock timeout'))).toBe(false);
  });

  it('does not match a plain Error or a non-error', () => {
    expect(isStatementTimeoutError(new Error('canceling statement due to statement timeout'))).toBe(false);
    expect(isStatementTimeoutError('57014')).toBe(false);
    expect(isStatementTimeoutError(null)).toBe(false);
    expect(isStatementTimeoutError(undefined)).toBe(false);
  });
});
