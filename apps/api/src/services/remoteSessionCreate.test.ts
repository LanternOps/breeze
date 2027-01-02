import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  evaluateCapability: vi.fn(),
  partnerIdForDevice: vi.fn(),
  partnerTrustMode: vi.fn(),
  unresolvedPartnerDecision: vi.fn(),
  insert: vi.fn(),
  select: vi.fn(),
  runOutsideDbContext: vi.fn(<T>(fn: () => T): T => fn()),
  withSystemDbAccessContext: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

vi.mock('./partnerTrust', () => ({
  evaluateCapability: mocks.evaluateCapability,
  partnerIdForDevice: mocks.partnerIdForDevice,
  unresolvedPartnerDecision: mocks.unresolvedPartnerDecision,
}));
vi.mock('../config/partnerTrustMode', () => ({ partnerTrustMode: mocks.partnerTrustMode }));
vi.mock('../db', () => ({
  db: { insert: mocks.insert, select: mocks.select },
  runOutsideDbContext: mocks.runOutsideDbContext,
  withSystemDbAccessContext: mocks.withSystemDbAccessContext,
}));
vi.mock('../db/schema', () => ({
  users: {
    id: 'users.id',
    permissionsEpoch: 'users.permissions_epoch',
    authEpoch: 'users.auth_epoch',
    mfaEpoch: 'users.mfa_epoch',
  },
  remoteSessions: { table: 'remote' },
  supportSessions: { table: 'support' },
  tunnelSessions: { table: 'tunnel' },
}));

import {
  createRemoteSession,
  RemoteSessionDeniedError,
  RemoteSessionLeaseBaselineError,
} from './remoteSessionCreate';

const remoteInput = {
  deviceId: 'device-1',
  orgId: 'org-1',
  userId: 'user-1',
  type: 'desktop' as const,
};
const supportInput = {
  partnerId: 'partner-1',
  orgId: 'org-1',
  createdByUserId: 'user-1',
  codeHash: 'hash',
  codeExpiresAt: new Date('2026-09-02T12:00:00Z'),
  hardExpiresAt: new Date('2026-09-02T18:00:00Z'),
};
const tunnelInput = {
  deviceId: 'device-1',
  orgId: 'org-1',
  userId: 'user-1',
  type: 'vnc' as const,
  status: 'pending' as const,
  targetHost: '127.0.0.1',
  targetPort: 5900,
};

/** Stub the `users.permissions_epoch` baseline read done for remote sessions. */
function epochSelect(rows: unknown[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  mocks.select.mockReturnValue({ from });
  return { from, where, limit };
}

function insertReturning(row: unknown) {
  const returning = vi.fn().mockResolvedValue([row]);
  const values = vi.fn().mockReturnValue({ returning });
  mocks.insert.mockReturnValue({ values });
  return { values, returning };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.partnerTrustMode.mockReturnValue('enforce');
  mocks.partnerIdForDevice.mockResolvedValue('partner-1');
  mocks.evaluateCapability.mockResolvedValue({ allow: true });
  epochSelect([{ permissionsEpoch: 7 }]);
});

describe.each([
  ['remote', remoteInput],
  ['support', supportInput],
  ['tunnel', tunnelInput],
] as const)('createRemoteSession(%s)', (kind, input) => {
  it('throws on deny and does not insert', async () => {
    mocks.evaluateCapability.mockResolvedValue({
      allow: false,
      code: 'TRUST_PROBATION',
      capability: 'remote_control',
      reason: 'probation_default_deny',
    });

    await expect(createRemoteSession(kind as never, input as never)).rejects.toMatchObject({
      code: 'TRUST_PROBATION',
      reason: 'probation_default_deny',
      capability: 'remote_control',
    } satisfies Partial<RemoteSessionDeniedError>);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('returns the inserted row when allowed', async () => {
    const row = { id: `${kind}-1`, status: 'pending' };
    insertReturning(row);
    await expect(createRemoteSession(kind as never, input as never)).resolves.toBe(row);
    expect(mocks.evaluateCapability).toHaveBeenCalledWith('remote_control', {
      partnerId: 'partner-1',
      deviceId: kind === 'support' ? undefined : 'device-1',
      userId: 'user-1',
      detail: { kind },
    });
    if (kind === 'support') {
      expect(mocks.partnerIdForDevice).not.toHaveBeenCalled();
    } else {
      expect(mocks.partnerIdForDevice).toHaveBeenCalledWith('device-1');
    }
  });

  it('inserts and returns in shadow mode', async () => {
    mocks.partnerTrustMode.mockReturnValue('shadow');
    mocks.evaluateCapability.mockResolvedValue({
      allow: true,
      shadowDenied: { code: 'TRUST_PROBATION', reason: 'probation_default_deny' },
    });
    const row = { id: `${kind}-shadow`, status: 'pending' };
    insertReturning(row);
    await expect(createRemoteSession(kind as never, input as never)).resolves.toBe(row);
    expect(mocks.insert).toHaveBeenCalledOnce();
  });

  it('skips partner lookup and evaluation when mode is off', async () => {
    mocks.partnerTrustMode.mockReturnValue('off');
    const row = { id: `${kind}-off`, status: 'pending' };
    insertReturning(row);
    await expect(createRemoteSession(kind as never, input as never)).resolves.toBe(row);
    expect(mocks.partnerIdForDevice).not.toHaveBeenCalled();
    expect(mocks.evaluateCapability).not.toHaveBeenCalled();
  });
});

// Only device-keyed kinds (remote, tunnel) resolve a partnerId via
// `partnerIdForDevice` and can hit the unresolved-partner branch; 'support'
// always carries a caller-supplied `partnerId` and never calls it.
describe.each([
  ['remote', remoteInput],
  ['tunnel', tunnelInput],
] as const)('createRemoteSession(%s) — unresolved device partner', (kind, input) => {
  it('throws with TRUST_RESTRICTED under enforce when the device partner cannot be resolved', async () => {
    mocks.partnerIdForDevice.mockResolvedValue(null);
    mocks.unresolvedPartnerDecision.mockResolvedValue({
      allow: false,
      code: 'TRUST_RESTRICTED',
      capability: 'remote_control',
      reason: 'partner_unresolved',
    });

    await expect(createRemoteSession(kind as never, input as never)).rejects.toMatchObject({
      code: 'TRUST_RESTRICTED',
      reason: 'partner_unresolved',
      capability: 'remote_control',
    } satisfies Partial<RemoteSessionDeniedError>);
    expect(mocks.unresolvedPartnerDecision).toHaveBeenCalledWith('remote_control');
    expect(mocks.evaluateCapability).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('allows under shadow when the device partner cannot be resolved', async () => {
    mocks.partnerTrustMode.mockReturnValue('shadow');
    mocks.partnerIdForDevice.mockResolvedValue(null);
    mocks.unresolvedPartnerDecision.mockResolvedValue({ allow: true });
    const row = { id: `${kind}-unresolved-shadow`, status: 'pending' };
    insertReturning(row);

    await expect(createRemoteSession(kind as never, input as never)).resolves.toBe(row);
    expect(mocks.unresolvedPartnerDecision).toHaveBeenCalledWith('remote_control');
  });
});

it('uses a caller-supplied id for a remote session when provided', async () => {
  const { values } = insertReturning({ id: 'caller-supplied-id', status: 'pending' });
  await createRemoteSession('remote', { ...remoteInput, id: 'caller-supplied-id' });
  expect(values).toHaveBeenCalledWith(expect.objectContaining({ id: 'caller-supplied-id' }));
});

it('passes tunnel values through verbatim', async () => {
  const { values } = insertReturning({ id: 'tunnel-1', status: 'pending' });
  await createRemoteSession('tunnel', tunnelInput);
  expect(values).toHaveBeenCalledWith(tunnelInput);
});

it('keeps support inserts in the escaped system DB context and strips partnerId', async () => {
  const { values } = insertReturning({ id: 'support-1', status: 'pending' });
  await createRemoteSession('support', supportInput);
  expect(mocks.runOutsideDbContext).toHaveBeenCalledOnce();
  expect(mocks.withSystemDbAccessContext).toHaveBeenCalledOnce();
  expect(values).toHaveBeenCalledWith(expect.not.objectContaining({ partnerId: expect.anything() }));
});

// ---------------------------------------------------------------------------
// Revocation-lease baseline: a desktop session with no epoch snapshot is
// unrenewable (the renew recheck treats a null baseline as a definitive
// negative), so creating one is worse than failing the create.
// ---------------------------------------------------------------------------

describe('the sign-in recorded on the row', () => {
  const live = { permissionsEpoch: 7, authEpoch: 6, mfaEpoch: 3 };
  const ofToken = { authEpochSnapshot: 5, mfaEpochSnapshot: 3 };

  it.each([
    ['remote', remoteInput],
    ['tunnel', tunnelInput],
  ] as const)('%s: keeps the counters of the token that opened it, not newer ones', async (kind, input) => {
    const { values } = insertReturning({ id: `${kind}-1`, status: 'pending' });
    epochSelect([live]);
    await createRemoteSession(kind as never, { ...input, ...ofToken } as never);
    expect(values).toHaveBeenCalledWith(expect.objectContaining(ofToken));
  });

  it.each([
    ['remote', remoteInput],
    ['tunnel', tunnelInput],
  ] as const)('%s: records the live counters for a caller without a session token', async (kind, input) => {
    const { values } = insertReturning({ id: `${kind}-1`, status: 'pending' });
    epochSelect([live]);
    await createRemoteSession(kind as never, input as never);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ authEpochSnapshot: 6, mfaEpochSnapshot: 3 }));
  });

  it('a tunnel opened with a token needs no extra read', async () => {
    insertReturning({ id: 'tunnel-1', status: 'pending' });
    await createRemoteSession('tunnel', { ...tunnelInput, ...ofToken });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it.each([
    ['remote', remoteInput],
    ['tunnel', tunnelInput],
  ] as const)('%s: an explicit "no record" stays one, whatever the live counters say', async (kind, input) => {
    const { values } = insertReturning({ id: `${kind}-1`, status: 'pending' });
    epochSelect([live]);
    await createRemoteSession(kind as never, { ...input, authEpochSnapshot: null, mfaEpochSnapshot: null } as never);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ authEpochSnapshot: null, mfaEpochSnapshot: null }));
  });

  it('a tunnel whose baseline cannot be read is created without a record', async () => {
    const { values } = insertReturning({ id: 'tunnel-1', status: 'pending' });
    epochSelect([]);
    await createRemoteSession('tunnel', tunnelInput);
    expect(values).toHaveBeenCalledWith(expect.not.objectContaining({ authEpochSnapshot: expect.anything() }));
  });
});

describe('desktop revocation-lease epoch baseline', () => {
  it('fails the create with a 503 when the epoch read throws', async () => {
    insertReturning({ id: 'remote-1', status: 'pending' });
    mocks.select.mockImplementation(() => {
      throw new Error('db down');
    });

    await expect(createRemoteSession('remote', remoteInput)).rejects.toBeInstanceOf(
      RemoteSessionLeaseBaselineError,
    );
    await expect(createRemoteSession('remote', remoteInput)).rejects.toMatchObject({
      status: 503,
    });
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('fails the create with a 503 when the user row is missing', async () => {
    insertReturning({ id: 'remote-1', status: 'pending' });
    epochSelect([]);

    await expect(createRemoteSession('remote', remoteInput)).rejects.toBeInstanceOf(
      RemoteSessionLeaseBaselineError,
    );
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('fails the create with a 503 when the epoch column is null', async () => {
    insertReturning({ id: 'remote-1', status: 'pending' });
    epochSelect([{ permissionsEpoch: null }]);

    await expect(createRemoteSession('remote', remoteInput)).rejects.toBeInstanceOf(
      RemoteSessionLeaseBaselineError,
    );
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('persists the epoch snapshot on the happy path', async () => {
    const { values } = insertReturning({ id: 'remote-1', status: 'pending' });
    epochSelect([{ permissionsEpoch: 42 }]);

    await createRemoteSession('remote', remoteInput);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ permissionsEpochSnapshot: 42 }),
    );
  });

  it.each(['terminal', 'file_transfer'] as const)(
    'still creates a %s session when the baseline is unavailable',
    async (type) => {
      const row = { id: `remote-${type}`, status: 'pending' };
      insertReturning(row);
      epochSelect([]);

      await expect(createRemoteSession('remote', { ...remoteInput, type })).resolves.toBe(row);
      expect(mocks.insert).toHaveBeenCalledOnce();
    },
  );
});
