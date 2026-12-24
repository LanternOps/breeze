import { describe, expect, it } from 'vitest';
import { isUnknownOutcome } from './unknownOutcome';

describe('isUnknownOutcome', () => {
  it.each([
    ['the device did not answer in time', 503, 'command_timeout', { code: 'command_timeout' }],
    ['the answer of the device could not be saved', 503, 'result_not_saved', { code: 'result_not_saved' }],
    ['our own error answer without a code', 500, undefined, { error: 'Internal Server Error' }],
    ['another 5xx of ours without a code', 501, undefined, { error: 'x' }],
    ['an error page', 500, undefined, null],
    ['a gateway answer', 502, undefined, null],
    ['no answer at all', 0, undefined, null],
    ['a page with status 200', 200, undefined, '<html>'],
  ])('is true for %s', (_name, status, code, body) => {
    expect(isUnknownOutcome(status, code, body)).toBe(true);
  });

  it.each([
    ['a 5xx that names its reason', 500, 'command_failed', { code: 'command_failed' }],
    ['a busy database', 503, 'DB_POOL_SATURATED', { code: 'DB_POOL_SATURATED' }],
    ['a refusal', 409, undefined, { error: 'x' }],
    ['a refusal with a code', 409, 'TENANT_INACTIVE', { code: 'TENANT_INACTIVE' }],
    ['a refusal without a readable body', 403, undefined, null],
    ['a success body that reports a failure', 200, undefined, { success: false }],
  ])('is false for %s', (_name, status, code, body) => {
    expect(isUnknownOutcome(status, code, body)).toBe(false);
  });
});
