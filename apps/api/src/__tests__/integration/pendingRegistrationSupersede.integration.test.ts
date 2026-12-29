/**
 * Real-Redis proof of SUPERSEDE_AND_STORE_SCRIPT (services/pendingRegistration.ts).
 * The unit suite fakes `eval`, so only this file shows the script's
 * compare-and-set leaves exactly one confirmable record per email.
 *
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/pendingRegistrationSupersede.integration.test.ts
 */
import './setup';
import { afterAll, describe, expect, it } from 'vitest';
import { createPendingRegistration, peekPendingRegistration } from '../../services/pendingRegistration';
import { closeRedis } from '../../services/redis';

const RUN = !!process.env.REDIS_URL;
const record = (passwordHash: string) => ({
  email: `supersede-${Date.now()}@example.com`,
  companyName: 'Acme',
  name: 'Admin',
  passwordHash,
  acceptTerms: true,
  termsVersion: 'v1',
  hostedExpectation: true,
});

describe.skipIf(!RUN)('pending registration supersession against real Redis', () => {
  afterAll(async () => { await closeRedis(); });

  it('a newer registration for the same email removes the older record', async () => {
    const base = record('first');
    const first = await createPendingRegistration(base);
    const second = await createPendingRegistration({ ...base, passwordHash: 'second' });
    expect(await peekPendingRegistration(first.tokenHash)).toBeNull();
    expect((await peekPendingRegistration(second.tokenHash))?.passwordHash).toBe('second');
  });

  it('concurrent registrations for the same email leave exactly one record', async () => {
    const base = record('racer');
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => createPendingRegistration({ ...base, passwordHash: `racer-${i}` })),
    );
    const live = await Promise.all(results.map((r) => peekPendingRegistration(r.tokenHash)));
    expect(live.filter((r) => r !== null)).toHaveLength(1);
  });
});
