/**
 * The guarded S3 client's address policy, asserted on the agents handed to the
 * AWS SDK and with real commands against a local server.
 *
 * Two directions matter and both are here. A self-hosted install backs up to
 * MinIO/a NAS on its own LAN, so RFC1918 must be reachable there; on hosted the
 * same endpoint is an SSRF primitive and must stay blocked. The third group is
 * the one that proves the opt-in did not become a blanket bypass: cloud
 * metadata and link-local are refused in BOTH modes.
 */
import http from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { HeadBucketCommand, type S3ClientConfig } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordSocketDials } from '../__tests__/helpers/socketDials';

const s3CtorMock = vi.hoisted(() => vi.fn());
// The real client, with its constructor argument recorded.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: class extends actual.S3Client {
      constructor(config: S3ClientConfig) {
        s3CtorMock(config);
        super(config);
      }
    },
  };
});

import { createGuardedS3Client } from './guardedS3Client';
import { SsrfBlockedError, __setLookupForTests } from './urlSafety';

/**
 * Build a client and hand back the DNS lookup its http agent will use. This is
 * the connect-time guard itself — asserting on it (rather than on a flag passed
 * around) is what makes the test non-vacuous.
 */
function guardedLookup(): LookupFunction {
  s3CtorMock.mockClear();
  createGuardedS3Client({ region: 'us-east-1', endpoint: 'http://storage.example.test:9000' });
  const config = s3CtorMock.mock.calls[0]?.[0] as {
    requestHandler: { httpAgent: { options: { lookup: LookupFunction } } };
  };
  return config.requestHandler.httpAgent.options.lookup;
}

/** Resolve through the guard, returning either the address or the error. */
function resolveVia(lookup: LookupFunction, host: string): Promise<{ err: Error | null; address: string }> {
  return new Promise((resolve) => {
    lookup(host, {}, (err, address) => resolve({ err: err as Error | null, address: address as string }));
  });
}

describe('createGuardedS3Client — private-network policy', () => {
  afterEach(() => {
    __setLookupForTests(null);
    delete process.env.IS_HOSTED;
  });

  it('allows an RFC1918 S3 endpoint when self-host is affirmatively declared', async () => {
    process.env.IS_HOSTED = 'false';
    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }]);

    const { err, address } = await resolveVia(guardedLookup(), 'minio.lan');

    expect(err).toBeNull();
    expect(address).toBe('10.0.0.5');
  });

  it('blocks the same RFC1918 endpoint on hosted', async () => {
    process.env.IS_HOSTED = 'true';
    __setLookupForTests(async () => [{ address: '10.0.0.5', family: 4 }]);

    const { err } = await resolveVia(guardedLookup(), 'minio.lan');

    expect(err).toBeInstanceOf(SsrfBlockedError);
  });

  it('blocks RFC1918 when IS_HOSTED is unset — the opt-in is fail-closed', async () => {
    // #570 lesson: an unmapped IS_HOSTED must never silently weaken security.
    __setLookupForTests(async () => [{ address: '192.168.1.10', family: 4 }]);

    const { err } = await resolveVia(guardedLookup(), 'nas.lan');

    expect(err).toBeInstanceOf(SsrfBlockedError);
  });

  it.each([
    ['self-host', 'false'],
    ['hosted', 'true'],
  ])('still blocks cloud metadata and link-local on %s', async (_mode, isHosted) => {
    process.env.IS_HOSTED = isHosted;

    for (const address of ['169.254.169.254', '169.254.10.1', 'fe80::1', '127.0.0.1']) {
      __setLookupForTests(async () => [{ address, family: address.includes(':') ? 6 : 4 }]);
      const { err } = await resolveVia(guardedLookup(), 'evil.example.test');
      expect(err, `${address} must stay blocked in ${_mode} mode`).toBeInstanceOf(SsrfBlockedError);
    }
  });
});

describe('createGuardedS3Client — endpoints that are IP addresses', () => {
  let requests: string[];
  let connections: number;
  let answer: boolean;
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    requests = [];
    connections = 0;
    answer = true;
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (answer) res.end();
    });
    server.on('connection', () => { connections++; });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function headBucket(host: string, config: Partial<S3ClientConfig> = {}): Promise<unknown> {
    const client = createGuardedS3Client({
      region: 'us-east-1',
      endpoint: `http://${host}:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      ...config,
    });
    try {
      return await client.send(new HeadBucketCommand({ Bucket: 'backups' }));
    } finally {
      client.destroy();
    }
  }

  // Loopback is refused in every mode, so a server on 127.0.0.1 cannot be the
  // allowed case by its own address. `recordSocketDials` stands in for the
  // network: the socket is told to connect to 10.0.0.5 and ends up at the
  // local server.
  it.each(['10.0.0.5', '167772165', '[::ffff:10.0.0.5]', '[fd12::5]'])(
    'sends a command to %s on self-host, and nothing at all on hosted',
    async (host) => {
      const dialed = recordSocketDials();

      vi.stubEnv('IS_HOSTED', 'true');
      await expect(headBucket(host)).rejects.toBeInstanceOf(SsrfBlockedError);
      expect({ dialed, connections, requests }).toEqual({ dialed: [], connections: 0, requests: [] });

      vi.stubEnv('IS_HOSTED', 'false');
      await expect(headBucket(host)).resolves.toMatchObject({ $metadata: { httpStatusCode: 200 } });
      expect(dialed).toHaveLength(1);
      expect(requests).toEqual(['HEAD /backups/']);
    },
  );

  it.each(['true', 'false'])('refuses 169.254.169.254 and loopback with IS_HOSTED=%s', async (isHosted) => {
    vi.stubEnv('IS_HOSTED', isHosted);

    // The local server really is at 127.0.0.1: nothing stands in for the network.
    await expect(headBucket('127.0.0.1')).rejects.toBeInstanceOf(SsrfBlockedError);
    expect({ connections, requests }).toEqual({ connections: 0, requests: [] });

    const dialed = recordSocketDials();
    await expect(headBucket('169.254.169.254')).rejects.toBeInstanceOf(SsrfBlockedError);
    expect({ dialed, connections, requests }).toEqual({ dialed: [], connections: 0, requests: [] });
  });

  it('takes request handler options only, not a complete handler', () => {
    // The client brings its own connections.
    const requestHandler = { handle: async () => ({ response: {} }) };
    expect(() => createGuardedS3Client({ region: 'us-east-1', requestHandler } as never))
      .toThrow(/request handler options/);
  });

  it("keeps the caller's request handler timeouts", async () => {
    vi.stubEnv('IS_HOSTED', 'false');
    recordSocketDials();
    answer = false;

    await expect(headBucket('10.0.0.5', {
      maxAttempts: 1,
      requestHandler: { requestTimeout: 100, throwOnRequestTimeout: true },
    })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(requests).toEqual(['HEAD /backups/']);
  });
});
