import { afterEach, describe, expect, it, vi } from 'vitest';

const warnSpy = vi.hoisted(() => vi.fn());
const refuseSpy = vi.hoisted(() => vi.fn());
vi.mock('./proxyTrustBootCheck', () => ({ warnOnTrustedProxyCidrMismatch: warnSpy, refuseOnTrustedProxyCidrFault: refuseSpy }));

import { validateConfig } from './validate';

const baseEnv: Record<string, string> = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/breeze',
  DATABASE_URL_APP: 'postgresql://breeze_app:request-secret@localhost:5432/breeze',
  JWT_SECRET: 'a7f3b9c2d1e4f6a8b0c3d5e7f9a1b3c5e7d9f1a3b5c7d9e1f3a5b7c9d1e3f5',
  APP_ENCRYPTION_KEY: '440e7e4bafb77c92cc38f818c90ad2e4c155089a438e6a790572a328e532b60a',
  MFA_ENCRYPTION_KEY: 'a725b6546832661a86e27bf46ea556099f163efc5a5f1daa58697f13f6204510',
  NODE_ENV: 'development',
  TRUSTED_PROXY_CIDRS: '198.51.100.7/32',
};

describe('validateConfig → proxy-trust boot check wiring (#2987)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    warnSpy.mockClear();
    refuseSpy.mockClear();
  });

  it('runs the check once, with the process env, after a successful validation', () => {
    process.env = { ...saved, ...baseEnv };
    validateConfig();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).toMatchObject({ TRUSTED_PROXY_CIDRS: '198.51.100.7/32' });
    expect(refuseSpy).not.toHaveBeenCalled();
  });

  // #13656 W5b: slots configured → the refusing check, and only it.
  const slotEnv = { BREEZE_INSTANCE_SLOT: 'api-1', BREEZE_API_SLOTS: 'api-1,api-2', BREEZE_REMOTE_TICKET_V3: 'true' };

  it('runs the refusing check, not the advisory one, when BREEZE_API_SLOTS lists slots', () => {
    process.env = { ...saved, ...baseEnv, ...slotEnv };
    validateConfig();
    expect(refuseSpy).toHaveBeenCalledTimes(1);
    expect(refuseSpy.mock.calls[0]![0]).toMatchObject({ BREEZE_API_SLOTS: 'api-1,api-2', TRUSTED_PROXY_CIDRS: '198.51.100.7/32' });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('lets the refusal out of validateConfig', () => {
    refuseSpy.mockImplementationOnce(() => { throw new Error('[proxy-trust] stale'); });
    process.env = { ...saved, ...baseEnv, ...slotEnv };
    expect(() => validateConfig()).toThrow('[proxy-trust] stale');
  });

  it('does not run the refusing check when validation fails', () => {
    process.env = { ...saved, ...baseEnv, ...slotEnv, JWT_SECRET: '' };
    expect(() => validateConfig()).toThrow();
    expect(refuseSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('reads the role the way the schema does: " Worker " is a worker', () => {
    process.env = { ...saved, ...baseEnv, ...slotEnv, BREEZE_ROLE: ' Worker ', APP_ENCRYPTION_KEY_ID: 'k1' };
    validateConfig();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(refuseSpy).not.toHaveBeenCalled();
  });

  it('a worker never serves a client, so it keeps the advisory check', () => {
    process.env = { ...saved, ...baseEnv, ...slotEnv, BREEZE_ROLE: 'worker', APP_ENCRYPTION_KEY_ID: 'k1' };
    validateConfig();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(refuseSpy).not.toHaveBeenCalled();
  });

  it('a blank BREEZE_API_SLOTS is the one-process path', () => {
    process.env = { ...saved, ...baseEnv, BREEZE_API_SLOTS: '  ' };
    validateConfig();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(refuseSpy).not.toHaveBeenCalled();
  });

  it('does not run when validation fails', () => {
    process.env = { ...saved, ...baseEnv, JWT_SECRET: '' };
    expect(() => validateConfig()).toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
