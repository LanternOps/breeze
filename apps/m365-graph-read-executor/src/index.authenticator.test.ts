// The authenticator owns the token id store that refuses a repeated internal
// token, so it must be built once per process: one built per request would
// start every request with an empty store and accept any token again.
import { afterEach, describe, expect, it, vi } from 'vitest';

const { served, factory } = vi.hoisted(() => ({
  served: { fetch: null as null | ((request: Request) => Promise<Response> | Response) },
  factory: { calls: 0, verify: vi.fn(async () => { throw new Error('refused'); }) },
}));

vi.mock('@hono/node-server', () => ({
  serve: (options: { fetch: (request: Request) => Promise<Response> | Response }) => {
    served.fetch = options.fetch;
    return { close() {} };
  },
}));
vi.mock('./config', () => ({
  loadExecutorConfig: () => ({
    internalAuthPublicJwk: {}, internalAuthKid: 'api-key-1', clientId: 'client', callbackUrl: 'https://cb.example.test',
    bindHost: '127.0.0.1', port: 0,
    sync: {
      continuationKey: 'k', signinActivityRpm: 4, signinEventsRpm: 4, syncMaxInFlight: 4, maxInFlight: 32,
    },
  }),
}));
vi.mock('./credentials/azureKeyVaultProvider', () => ({
  AzureKeyVaultCertificateProvider: { fromConfig: () => ({}) },
}));
vi.mock('./microsoft/graphClient', () => ({ createMicrosoftGraphClient: () => ({}) }));
vi.mock('./operations', () => ({ createExecutorOperations: () => ({}) }));
vi.mock('./syncContinuation', () => ({ createSyncContinuationCodec: () => ({}) }));
vi.mock('./signinLimiter', () => ({ createSigninLimiter: () => ({}) }));
vi.mock('./signinEventsLimiter', () => ({ createSigninEventsLimiter: () => ({}) }));
vi.mock('./internalAuth', async (importActual) => ({
  ...(await importActual<typeof import('./internalAuth')>()),
  createEdDsaInternalRequestAuthenticator: async () => {
    factory.calls += 1;
    return { verify: factory.verify };
  },
}));

import { startConfiguredExecutor } from './index';

afterEach(() => {
  served.fetch = null;
  factory.calls = 0;
  factory.verify.mockClear();
});

describe('executor process wiring', () => {
  it('builds exactly one authenticator per process and uses it for every request', async () => {
    const server = await startConfiguredExecutor();
    expect(factory.calls).toBe(1);

    for (let i = 0; i < 3; i += 1) {
      const res = await served.fetch!(new Request('http://executor.internal/v1/retest', {
        method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: '{}',
      }));
      expect(res.status).toBe(401);
    }

    expect(factory.calls).toBe(1);
    expect(factory.verify).toHaveBeenCalledTimes(3);
    server.close();
  });
});
