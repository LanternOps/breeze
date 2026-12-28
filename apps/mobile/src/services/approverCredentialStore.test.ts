import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APPROVER_ATTESTED_KEY,
  APPROVER_CREDENTIAL_ID_KEY,
  APPROVER_OWNER_KEY,
  clearApproverCredential,
  readApproverCredential,
  readSessionOwner,
  writeApproverCredential,
} from './approverCredentialStore';
import { advanceSessionGeneration, commitIfCurrent, currentSessionGeneration } from './sessionGeneration';

const store = new Map<string, string>();
const secureStore = {
  getItemAsync: vi.fn(async (k: string) => store.get(k) ?? null),
  deleteItemAsync: vi.fn(async (k: string) => {
    store.delete(k);
  }),
  setItemAsync: vi.fn(async (k: string, v: string) => {
    store.set(k, v);
  }),
};
vi.mock('expo-secure-store', () => ({
  getItemAsync: (...a: [string]) => secureStore.getItemAsync(...a),
  deleteItemAsync: (...a: [string]) => secureStore.deleteItemAsync(...a),
  setItemAsync: (...a: [string, string]) => secureStore.setItemAsync(...a),
}));

const sentry = { captureException: vi.fn() };
vi.mock('@sentry/react-native', () => ({
  captureException: (...a: unknown[]) => sentry.captureException(...a),
}));

const USER_KEY = 'breeze_user';

function seed(record: { credentialId: string; attested?: boolean; owner?: string | null }, signedIn: string | null) {
  store.set(APPROVER_CREDENTIAL_ID_KEY, record.credentialId);
  if (record.attested) store.set(APPROVER_ATTESTED_KEY, '1');
  if (record.owner) store.set(APPROVER_OWNER_KEY, record.owner);
  if (signedIn) store.set(USER_KEY, JSON.stringify({ id: signedIn, email: `${signedIn}@example.test` }));
}

beforeEach(() => {
  store.clear();
  secureStore.getItemAsync.mockReset().mockImplementation(async (k: string) => store.get(k) ?? null);
  secureStore.setItemAsync.mockClear();
  secureStore.deleteItemAsync.mockReset().mockImplementation(async (k: string) => {
    store.delete(k);
  });
  sentry.captureException.mockReset();
});

describe('readApproverCredential', () => {
  it('returns the record to the user who registered it', async () => {
    seed({ credentialId: 'cred-1', attested: true, owner: 'user-1' }, 'user-1');

    await expect(readApproverCredential()).resolves.toEqual({ credentialId: 'cred-1', attested: true });
    expect(secureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('clears the record when a different user is signed in', async () => {
    seed({ credentialId: 'cred-1', attested: true, owner: 'user-1' }, 'user-2');

    await expect(readApproverCredential()).resolves.toBeNull();
    expect(store.has(APPROVER_CREDENTIAL_ID_KEY)).toBe(false);
    expect(store.has(APPROVER_ATTESTED_KEY)).toBe(false);
    expect(store.has(APPROVER_OWNER_KEY)).toBe(false);
  });

  it('clears a record that names no owner (written by an older build)', async () => {
    seed({ credentialId: 'cred-old', owner: null }, 'user-1');

    await expect(readApproverCredential()).resolves.toBeNull();
    expect(store.has(APPROVER_CREDENTIAL_ID_KEY)).toBe(false);
  });

  it('keeps the record but hands it to nobody while no one is signed in', async () => {
    seed({ credentialId: 'cred-1', owner: 'user-1' }, null);

    await expect(readApproverCredential()).resolves.toBeNull();
    expect(store.get(APPROVER_CREDENTIAL_ID_KEY)).toBe('cred-1');
    expect(secureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('leaves a record with no owner in place, unused, while no one is signed in', async () => {
    seed({ credentialId: 'cred-old', owner: null }, null);
    const listOwnCredentialIds = vi.fn(async () => ['cred-old']);

    await expect(readApproverCredential(listOwnCredentialIds)).resolves.toBeNull();
    expect(store.get(APPROVER_CREDENTIAL_ID_KEY)).toBe('cred-old');
    expect(listOwnCredentialIds).not.toHaveBeenCalled();
    expect(secureStore.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('returns nothing when no record exists', async () => {
    store.set(USER_KEY, JSON.stringify({ id: 'user-1' }));
    await expect(readApproverCredential()).resolves.toBeNull();
  });

  it('keeps a record with no owner when the server cannot be asked, and adopts it on a later read', async () => {
    seed({ credentialId: 'cred-old', attested: true, owner: null }, 'user-1');
    const unreachable = vi.fn(async (): Promise<string[]> => { throw new Error('HTTP 503'); });

    await expect(readApproverCredential(unreachable)).resolves.toBeNull();
    expect(store.get(APPROVER_CREDENTIAL_ID_KEY)).toBe('cred-old');
    expect(store.get(APPROVER_ATTESTED_KEY)).toBe('1');
    expect(secureStore.deleteItemAsync).not.toHaveBeenCalled();

    const listOwnCredentialIds = vi.fn(async () => ['cred-old']);
    await expect(readApproverCredential(listOwnCredentialIds)).resolves.toEqual({ credentialId: 'cred-old', attested: true });
    expect(store.get(APPROVER_OWNER_KEY)).toBe('user-1');
  });

  it('clears a record with no owner when the server answers and does not list it', async () => {
    seed({ credentialId: 'cred-old', owner: null }, 'user-1');
    const listOwnCredentialIds = vi.fn(async () => ['cred-other']);

    await expect(readApproverCredential(listOwnCredentialIds)).resolves.toBeNull();
    expect(store.has(APPROVER_CREDENTIAL_ID_KEY)).toBe(false);
  });

  it('leaves a registration that lands while another user\'s record is being read', async () => {
    seed({ credentialId: 'cred-1', owner: 'user-1' }, 'user-2');
    // user-2 finishes registering while the reader is between its reads.
    secureStore.getItemAsync.mockImplementation(async (k: string) => {
      const value = store.get(k) ?? null;
      if (k === USER_KEY) {
        store.set(APPROVER_OWNER_KEY, 'user-2');
        store.set(APPROVER_CREDENTIAL_ID_KEY, 'cred-2');
      }
      return value;
    });

    await readApproverCredential();
    expect(store.get(APPROVER_CREDENTIAL_ID_KEY)).toBe('cred-2');
    expect(store.get(APPROVER_OWNER_KEY)).toBe('user-2');
  });

  it('clears another user\'s record only after a session write already in flight has committed', async () => {
    seed({ credentialId: 'cred-1', owner: 'user-1' }, 'user-2');
    let release!: () => void;
    const held = commitIfCurrent(currentSessionGeneration(), () => new Promise<void>((resolve) => { release = resolve; }));

    const read = readApproverCredential();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get(APPROVER_CREDENTIAL_ID_KEY)).toBe('cred-1');

    release();
    await held;
    await expect(read).resolves.toBeNull();
    expect(store.has(APPROVER_CREDENTIAL_ID_KEY)).toBe(false);
  });

  it('never hands out another user\'s record even when clearing it fails, and reports the failure', async () => {
    seed({ credentialId: 'cred-1', owner: 'user-1' }, 'user-2');
    const locked = new Error('keychain locked');
    secureStore.deleteItemAsync.mockRejectedValue(locked);

    await expect(readApproverCredential()).resolves.toBeNull();
    expect(sentry.captureException).toHaveBeenCalledWith(locked, expect.anything());
  });
});

describe('clearApproverCredential', () => {
  it('attempts every delete and rethrows the first failure', async () => {
    const locked = new Error('keychain locked');
    secureStore.deleteItemAsync.mockImplementation(async (k: string) => {
      if (k === APPROVER_CREDENTIAL_ID_KEY) throw locked;
      store.delete(k);
    });

    await expect(clearApproverCredential()).rejects.toBe(locked);
    const keys = secureStore.deleteItemAsync.mock.calls.map((c) => c[0]);
    expect(keys).toEqual(
      expect.arrayContaining([APPROVER_CREDENTIAL_ID_KEY, APPROVER_ATTESTED_KEY, APPROVER_OWNER_KEY]),
    );
  });
});

describe('readSessionOwner', () => {
  it('pairs the signed-in user with the session generation taken before the user is read', async () => {
    store.set(USER_KEY, JSON.stringify({ id: 'user-1' }));
    const before = currentSessionGeneration();
    // A sign-out lands while the stored user is being read.
    secureStore.getItemAsync.mockImplementationOnce(async (k: string) => {
      advanceSessionGeneration();
      return store.get(k) ?? null;
    });

    await expect(readSessionOwner()).resolves.toEqual({ sessionGeneration: before, userId: 'user-1' });
  });
});

describe('writeApproverCredential', () => {
  it('never pairs the previous credential with the new marker when a write is cut short', async () => {
    seed({ credentialId: 'cred-old', owner: 'user-1' }, 'user-1');
    secureStore.setItemAsync.mockImplementationOnce(async (k: string, v: string) => {
      store.set(k, v);
      throw new Error('killed');
    });

    await expect(
      writeApproverCredential({ credentialId: 'cred-new', attested: true, ownerUserId: 'user-1' }),
    ).rejects.toThrow('killed');
    expect(store.get(APPROVER_ATTESTED_KEY)).toBe('1');
    expect(store.has(APPROVER_CREDENTIAL_ID_KEY)).toBe(false);
  });
});
