import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The ack key must come from the same key material the server's secret helper
// resolves, so an install configured through any accepted key name can seal
// and open relay acks. Each test loads fresh modules because the secret helper
// caches the resolved key.

vi.mock('./redis', () => ({ getRedis: vi.fn(() => null) }));
vi.mock('../routes/agentWs', () => ({ isAgentConnected: vi.fn(), writeCommandToLocalSocket: vi.fn() }));
vi.mock('./agentPresence', () => ({ probeAgentPresence: vi.fn(), readAgentPresence: vi.fn() }));
vi.mock('../db', () => ({ hasDbAccessContext: vi.fn(() => false) }));
vi.mock('./bullmqQueue', () => ({ createInstrumentedQueue: vi.fn() }));
vi.mock('../config/env', () => ({ breezeRole: vi.fn(() => 'all') }));

const KEY_NAMES = [
  'APP_ENCRYPTION_KEY',
  'SSO_ENCRYPTION_KEY',
  'SECRET_ENCRYPTION_KEY',
  'APP_ENCRYPTION_KEY_ID',
  'SECRET_ENCRYPTION_KEY_ID',
  'APP_ENCRYPTION_KEYRING',
  'SECRET_ENCRYPTION_KEYRING',
  'JWT_SECRET',
  'SESSION_SECRET',
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of [...KEY_NAMES, 'NODE_ENV']) saved[name] = process.env[name];
  for (const name of KEY_NAMES) delete process.env[name];
  vi.resetModules();
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
});

async function loadModules() {
  const relay = await import('./agentCommandRelay');
  const secrets = await import('./secretCrypto');
  return { relay, secrets };
}

describe('relay ack key follows the server secret helper', () => {
  it('seals and opens an ack in production when only the alias key name is set', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SSO_ENCRYPTION_KEY = 'alias-only-key-material-for-relay-acks';
    const { relay } = await loadModules();

    const sealed = relay.sealRelayAck('relay-alias', { status: 'sent', via: 'relay' });
    expect(relay.openRelayAck('relay-alias', sealed)).toEqual({ status: 'sent', via: 'relay' });
  });

  it('with no key set in production, refuses to seal exactly as the secret helper refuses to encrypt', async () => {
    process.env.NODE_ENV = 'production';
    const { relay, secrets } = await loadModules();

    expect(() => secrets.encryptSecret('x')).toThrow(secrets.SecretKeyMaterialError);
    expect(() => relay.sealRelayAck('relay-none', { status: 'sent', via: 'relay' })).toThrow(
      secrets.SecretKeyMaterialError,
    );
  });

  it('an ack sealed under one key does not open under another', async () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENCRYPTION_KEY = 'first-key-material-for-relay-acks';
    const first = await loadModules();
    const sealed = first.relay.sealRelayAck('relay-k', { status: 'offline' });

    vi.resetModules();
    process.env.APP_ENCRYPTION_KEY = 'second-key-material-for-relay-acks';
    const second = await loadModules();
    expect(second.relay.openRelayAck('relay-k', sealed)).toBeUndefined();
  });

  it('an ack sealed under the previous key still opens while that key is retained in the keyring', async () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENCRYPTION_KEY_ID = 'old';
    process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ old: 'old-key-material', new: 'new-key-material' });
    const before = await loadModules();
    const sealed = before.relay.sealRelayAck('relay-r', { status: 'sent', via: 'relay' });

    vi.resetModules();
    process.env.APP_ENCRYPTION_KEY_ID = 'new';
    const after = await loadModules();
    expect(after.relay.openRelayAck('relay-r', sealed)).toEqual({ status: 'sent', via: 'relay' });
  });
});
