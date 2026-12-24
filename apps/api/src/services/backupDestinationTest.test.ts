import { describe, expect, it } from 'vitest';
import { destinationTestReason, readLastDestinationTest } from './backupDestinationTest';

const failure = (props: Record<string, unknown>) => Object.assign(new Error('x'), props);

describe('destinationTestReason', () => {
  it.each([
    [failure({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND storage.example.test' }), 'host_not_found'],
    [new Error('getaddrinfo EAI_AGAIN storage.example.test'), 'host_not_found'],
    [failure({ cause: failure({ code: 'ECONNREFUSED' }) }), 'refused'],
    [failure({ name: 'TimeoutError' }), 'timeout'],
    [failure({ code: 'ETIMEDOUT' }), 'timeout'],
    [failure({ name: 'InvalidAccessKeyId', $metadata: { httpStatusCode: 403 } }), 'access_denied'],
    [failure({ name: '403', $metadata: { httpStatusCode: 403 } }), 'access_denied'],
    [failure({ name: 'NoSuchBucket' }), 'bucket_not_found'],
    [failure({ name: 'NotFound', $metadata: { httpStatusCode: 404 } }), 'bucket_not_found'],
    [failure({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), 'certificate'],
    [new Error('Backups to S3 storage require the storage endpoint to use HTTPS.'), null],
    ['nonsense', null],
  ])('%s is %s', (error, reason) => {
    expect(destinationTestReason(error)).toBe(reason);
  });
});

describe('readLastDestinationTest', () => {
  it('reads the stored outcome, and says nothing for a row tested before it was stored', () => {
    const at = '2026-12-01T00:00:00.000Z';
    expect(readLastDestinationTest({ connection: { status: 'failed', reason: 'refused' } }, at)).toEqual({ status: 'failed', reason: 'refused', checkedAt: at });
    expect(readLastDestinationTest({ connection: { status: 'success', reason: 'made up' } }, at)).toEqual({ status: 'success', reason: null, checkedAt: at });
    expect(readLastDestinationTest({ objectLock: { supported: false, error: 'x' } }, at)).toBeNull();
    expect(readLastDestinationTest(null, at)).toBeNull();
    expect(readLastDestinationTest({ connection: { status: 'failed' } }, null)).toBeNull();
  });
});
