import { describe, expect, it, vi } from 'vitest';
import { AuthIssuanceCapabilityError } from './authBrowserTransition';
import {
  revokeAllSessionsForTerminalLogout,
  createTerminalLogoutService,
  type TerminalLogoutDependencies,
  type TerminalLogoutFamily,
  type TerminalLogoutTransaction,
  type TerminalLogoutUser,
} from './terminalLogout';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const FA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TRANSITION = '44444444-4444-4444-8444-444444444444';

function harness(options: {
  refresh?: Record<string, unknown> | null;
  refreshDigest?: string | null;
  refreshAuthority?:
    | { kind: 'current'; userId: string; familyId: string }
    | { kind: 'legacy_or_stale_family'; familyId: string }
    | { kind: 'invalid' };
  rollback?: boolean;
  cleanupFailure?: boolean;
  transitionState?: 'active' | 'logout_pending' | 'retired';
} = {}) {
  const events: string[] = [];
  // Shared durable state: two logouts on one binding are serialized by the
  // transition lock, so the second sees whatever the first committed.
  let transitionState = options.transitionState ?? 'active';
  const globallyRevoked: string[] = [];
  const exactlyRevoked: string[] = [];
  const phoneRevoked: string[] = [];
  const users = new Map<string, TerminalLogoutUser>([
    [A, { id: A, status: 'active' as const, authEpoch: 4, mfaEpoch: 9 }],
    [B, { id: B, status: 'active' as const, authEpoch: 6, mfaEpoch: 2 }],
    [C, { id: C, status: 'active' as const, authEpoch: 8, mfaEpoch: 3 }],
  ]);
  const families = new Map<string, TerminalLogoutFamily>([
    [FA, { familyId: FA, userId: A, revokedAt: null, absoluteExpiresAt: new Date('2030-01-01'), currentRefreshJtiDigest: 'fa' }],
    [FB, { familyId: FB, userId: B, revokedAt: null, absoluteExpiresAt: new Date('2030-01-01'), currentRefreshJtiDigest: Object.hasOwn(options, 'refreshDigest') ? options.refreshDigest! : 'digest-current' }],
    [FC, { familyId: FC, userId: C, revokedAt: null, absoluteExpiresAt: new Date('2030-01-01'), currentRefreshJtiDigest: 'fc' }],
  ]);

  const tx: TerminalLogoutTransaction = {
    transition: {
      id: TRANSITION,
      generation: 3,
      state: transitionState,
      currentUserId: C,
      currentFamilyId: FC,
      databaseNow: new Date(1_850_000_000 * 1000),
    },
    lockUsers: vi.fn(async (ids: readonly string[]) => {
      events.push(`users:${ids.join(',')}`);
      return new Map(ids.flatMap((id) => users.has(id) ? [[id, users.get(id)!]] : []));
    }),
    lockFamilies: vi.fn(async (userIds, familyIds) => {
      events.push(`families:${userIds.join(',')}|${familyIds.join(',')}`);
      return new Map([...families].filter(([id, family]) =>
        userIds.includes(family.userId) || familyIds.includes(id)));
    }),
    classifyRefreshAuthority: vi.fn(async () => {
      events.push('classify-refresh');
      return options.refreshAuthority ?? { kind: 'current' as const, userId: B, familyId: FB };
    }),
    globallyRevokeUser: vi.fn(async (id) => {
      globallyRevoked.push(id);
      const user = users.get(id)!;
      users.set(id, { ...user, authEpoch: user.authEpoch + 1 });
      for (const [familyId, family] of families) {
        if (family.userId === id && !family.revokedAt) {
          families.set(familyId, { ...family, revokedAt: new Date(1_850_000_000 * 1000) });
        }
      }
    }),
    exactlyRevokeFamily: vi.fn(async (id) => {
      exactlyRevoked.push(id);
      const family = families.get(id)!;
      families.set(id, { ...family, revokedAt: family.revokedAt ?? new Date(1_850_000_000 * 1000) });
    }),
    recordDeliberateSignOut: vi.fn(async (id, authEpoch) => {
      events.push(`deliberate:${id}:${authEpoch}:live=${users.get(id)!.authEpoch}`);
    }),
    endPhoneSessions: vi.fn(async (userId, familyId) => {
      phoneRevoked.push(`${userId}/${familyId}`);
    }),
    retireWithSuccessor: vi.fn(async () => {
      events.push('retire');
      transitionState = 'retired';
      return { kind: 'browser' as const, value: 'c2' };
    }),
    markLogoutPending: vi.fn(async ({ logoutId, nonceDigest }) => {
      events.push('pending');
      return { transitionId: TRANSITION, logoutId, generation: 4, nonceDigest };
    }),
  };

  const cleanup = vi.fn(async () => {
    events.push('cleanup');
    if (options.cleanupFailure) throw new Error('redis unavailable');
  });
  const deps: TerminalLogoutDependencies = {
    verifyRefreshToken: vi.fn(async () => options.refresh ?? null),
    withLockedTransition: vi.fn(async (_binding, callback) => {
      events.push('transition');
      if (options.rollback) throw new Error('postgres rollback');
      if (transitionState === 'logout_pending') throw new Error('binding is logout pending');
      return callback({ ...tx, transition: { ...tx.transition, state: transitionState } });
    }),
    cleanup,
    randomUuid: vi.fn(() => '55555555-5555-4555-8555-555555555555'),
    randomNonce: vi.fn(() => 'ab'.repeat(32)),
  };
  return { service: createTerminalLogoutService(deps), events, globallyRevoked, exactlyRevoked, phoneRevoked, cleanup, tx };
}

const access = { userId: A, authEpoch: 4, mfaEpoch: 9, familyId: FA };
const binding = { kind: 'browser' as const, value: 'c1' };

describe('terminal logout subject classification', () => {
  it('globally revokes live bearer A and current refresh B, exactly revokes linked C, in lock order', async () => {
    const h = harness({
      refresh: { type: 'refresh', sub: B, fam: FB, jti: 'refresh-jti', aep: 6, mep: 2 },
    });

    await expect(h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: 'refresh' }))
      .resolves.toEqual({ replacement: { kind: 'browser', value: 'c2' }, cleanupOk: true });

    expect(h.events.slice(0, 3)).toEqual([
      'transition',
      `users:${A},${B},${C}`,
      `families:${A},${B},${C}|${FA},${FB},${FC}`,
    ]);
    expect(h.events.indexOf('classify-refresh')).toBeGreaterThan(h.events.findIndex((event) =>
      event.startsWith('families:')));
    expect(h.globallyRevoked).toEqual([A, B]);
    expect(h.exactlyRevoked).toEqual([FC]);
    expect(h.events.indexOf('cleanup')).toBeGreaterThan(h.events.indexOf('retire'));
  });

  it.each([
    ['stale', 'stale-digest'],
    ['legacy', null],
  ])('revokes a %s refresh token family exactly without granting global authority', async (_kind, digest) => {
    const h = harness({
      refreshDigest: digest,
      refreshAuthority: { kind: 'legacy_or_stale_family', familyId: FB },
      refresh: { type: 'refresh', sub: B, fam: FB, jti: 'refresh-jti', aep: 6, mep: 2 },
    });

    await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: 'refresh' });

    expect(h.globallyRevoked).toEqual([A]);
    expect(h.exactlyRevoked).toEqual([FB, FC]);
  });

  it('ignores invalid refresh authority instead of deriving a global subject from it', async () => {
    const h = harness({
      refresh: { type: 'access', sub: B, fam: FB, jti: 'forged' },
      refreshAuthority: { kind: 'invalid' },
    });
    await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: 'invalid' });
    expect(h.globallyRevoked).toEqual([A]);
    expect(h.exactlyRevoked).toEqual([FC]);
  });

  it('does not turn a stale bearer into authority after acquiring the user lock', async () => {
    const h = harness();
    await h.service.performOrdinaryTerminalLogout({
      binding,
      access: { ...access, authEpoch: 3 },
      refreshToken: null,
    });
    expect(h.globallyRevoked).toEqual([]);
    expect(h.exactlyRevoked).toEqual([FC]);
  });
});

describe('a sign-out the person asked for', () => {
  const recorded = (h: ReturnType<typeof harness>) => h.events.filter((event) => event.startsWith('deliberate:'));

  it.each(['performOrdinaryTerminalLogout', 'prepareCfTerminalLogout'] as const)(
    '%s records it for them alone, after their epoch advanced and before the binding is given up',
    async (method) => {
      const h = harness({ refresh: { type: 'refresh', sub: B, fam: FB, jti: 'refresh-jti', aep: 6, mep: 2 } });
      await h.service[method]({ binding, access, refreshToken: 'refresh', deliberate: true });

      expect(h.globallyRevoked).toEqual([A, B]);
      expect(recorded(h)).toEqual([`deliberate:${A}:4:live=5`]);
      const givenUp = h.events.findIndex((event) => event === 'retire' || event === 'pending');
      expect(h.events.findIndex((event) => event.startsWith('deliberate:'))).toBeLessThan(givenUp);
    },
  );

  it.each([undefined, false])('records nothing when the request says %s', async (deliberate) => {
    const h = harness();
    await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null, deliberate });
    expect(recorded(h)).toEqual([]);
  });

  it('is recorded also when a sign-out nobody asked for won the race', async () => {
    const h = harness();
    await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null });
    await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null, deliberate: true });
    expect(h.globallyRevoked).toEqual([A]);
    expect(recorded(h)).toEqual([`deliberate:${A}:4:live=5`]);
  });

  it('fails the sign-out when it cannot be recorded, so that nothing is half done', async () => {
    const h = harness();
    vi.mocked(h.tx.recordDeliberateSignOut).mockRejectedValueOnce(new Error('postgres write failed'));
    await expect(h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null, deliberate: true }))
      .rejects.toThrow('postgres write failed');
    expect(h.tx.retireWithSuccessor).not.toHaveBeenCalled();
  });
});

describe('terminal logout transaction boundaries', () => {
  it('keeps durable success authoritative when Redis cleanup fails after commit', async () => {
    const h = harness({ cleanupFailure: true });
    await expect(h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null }))
      .resolves.toEqual({ replacement: { kind: 'browser', value: 'c2' }, cleanupOk: false });
    expect(h.globallyRevoked).toEqual([A]);
  });

  it('propagates PostgreSQL rollback and never runs post-commit cleanup', async () => {
    const h = harness({ rollback: true });
    await expect(h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null }))
      .rejects.toThrow('postgres rollback');
    expect(h.cleanup).not.toHaveBeenCalled();
  });

  it('prepares CF logout by clearing refresh authority while keeping C1 pending', async () => {
    const h = harness();
    const result = await h.service.prepareCfTerminalLogout({ binding, access, refreshToken: null });
    expect(result).toEqual({
      transitionId: TRANSITION,
      logoutId: '55555555-5555-4555-8555-555555555555',
      generation: 4,
      nonce: 'ab'.repeat(32),
      issuedAt: 1_850_000_000,
      expiresAt: 1_850_000_300,
      cleanupOk: true,
    });
    expect(h.tx.retireWithSuccessor).not.toHaveBeenCalled();
    expect(h.tx.markLogoutPending).toHaveBeenCalledTimes(1);
  });
});

describe('terminal logout on a binding a concurrent logout already retired (#13567)', () => {
  const refreshPayload = { type: 'refresh', sub: B, fam: FB, jti: 'refresh-jti', aep: 6, mep: 2 };

  it.each([
    ['with-refresh first', ['refresh', null]],
    ['bearer-only first', [null, 'refresh']],
  ] as const)('two logouts for one session both succeed, %s, and revoke each subject once', async (_order, tokens) => {
    const h = harness({ refresh: refreshPayload });

    const results = [];
    for (const refreshToken of tokens) {
      results.push(await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken }));
    }

    expect(results.map((result) => result.replacement)).toEqual([
      { kind: 'browser', value: 'c2' },
      { kind: 'browser', value: 'c2' },
    ]);
    // The loser found the bearer already dead: no second epoch advance.
    expect(h.globallyRevoked.filter((id) => id === A)).toEqual([A]);
    expect(h.tx.retireWithSuccessor).toHaveBeenCalledTimes(2);
  });

  it('answers the loser with the deterministic successor and revokes nothing new', async () => {
    const h = harness({ transitionState: 'retired' });
    await expect(h.service.performOrdinaryTerminalLogout({
      binding,
      access: { ...access, authEpoch: 3 },
      refreshToken: null,
    })).resolves.toEqual({ replacement: { kind: 'browser', value: 'c2' }, cleanupOk: true });
    expect(h.globallyRevoked).toEqual([]);
  });

  it('still durably revokes a bearer that is live on a retired binding', async () => {
    const h = harness({ transitionState: 'retired' });
    await h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null });
    expect(h.globallyRevoked).toEqual([A]);
  });

  it('propagates a real revocation-store failure on a retired binding', async () => {
    const h = harness({ transitionState: 'retired' });
    vi.mocked(h.tx.globallyRevokeUser).mockRejectedValueOnce(new Error('postgres write failed'));
    await expect(h.service.performOrdinaryTerminalLogout({ binding, access, refreshToken: null }))
      .rejects.toThrow('postgres write failed');
    expect(h.cleanup).not.toHaveBeenCalled();
  });

  it('keeps CF logout refusing a retired binding before touching any subject', async () => {
    const h = harness({ transitionState: 'retired' });
    await expect(h.service.prepareCfTerminalLogout({ binding, access, refreshToken: null }))
      .rejects.toBeInstanceOf(AuthIssuanceCapabilityError);
    expect(h.tx.lockUsers).not.toHaveBeenCalled();
    expect(h.globallyRevoked).toEqual([]);
    expect(h.cleanup).not.toHaveBeenCalled();
  });
});

describe('revokeAllSessionsForTerminalLogout', () => {
  it('signs the user out everywhere and cancels a pending email-address change in the same transaction', async () => {
    const writes: Array<Record<string, unknown>> = [];
    const tx = {
      update: vi.fn(() => ({
        set: (values: Record<string, unknown>) => {
          writes.push(values);
          const where: any = () => {
            const result: any = Promise.resolve(undefined);
            result.returning = async () => [{ authEpoch: 5, mfaEpoch: 9, emailEpoch: 1, passwordResetEpoch: 1, credentialEpoch: 1 }];
            return result;
          };
          return { where };
        },
      })),
    };

    await revokeAllSessionsForTerminalLogout(tx as any, A);

    expect(writes.some((values) => 'authEpoch' in values)).toBe(true);
    expect(writes.some((values) => 'revokedReason' in values)).toBe(true);
    expect(writes).toContainEqual(expect.objectContaining({ pendingEmail: null, pendingEmailRequestedAt: null }));
  });
});

describe('native terminal logout', () => {
  it('revokes the session its binding owns, and older ones of that phone, and retires the binding', async () => {
    const h = harness();
    const result = await h.service.performNativeTerminalLogout({ kind: 'native', value: 'c1' });
    expect(result).toEqual({ userId: C, alreadyEnded: false });
    expect(h.exactlyRevoked).toEqual([FC]);
    expect(h.phoneRevoked).toEqual([`${C}/${FC}`]);
    expect(h.globallyRevoked).toEqual([]);
    expect(h.events).toEqual(['transition', `users:${C}`, `families:${C}|${FC}`, 'retire']);
  });

  it('reports a repeat on a retired binding as already ended', async () => {
    const h = harness({ transitionState: 'retired' });
    await expect(h.service.performNativeTerminalLogout({ kind: 'native', value: 'c1' }))
      .resolves.toEqual({ userId: C, alreadyEnded: true });
  });
});
