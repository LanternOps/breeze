import * as SecureStore from 'expo-secure-store';
import { AUTH_USER_KEY } from './authSessionKeys';
import { commitIfCurrent, currentSessionGeneration } from './sessionGeneration';

/**
 * Where this install records the approval key it registered with the server.
 * Kept apart from `approverDevice.ts` so it can be read and cleared without
 * loading the native signing modules (telemetry is loaded only on a failed
 * clear, below).
 */
export const APPROVER_CREDENTIAL_ID_KEY = 'breeze_approver_credential_id';
/** '1' when the credential above was registered through the attested key. */
export const APPROVER_ATTESTED_KEY = 'breeze_approver_attested';
/** Id of the user who registered the credential above. */
export const APPROVER_OWNER_KEY = 'breeze_approver_owner_user_id';

export interface ApproverCredential {
  credentialId: string;
  attested: boolean;
}

/** Id of the user whose session is stored on this install, if any. */
export async function readSignedInUserId(): Promise<string | null> {
  const raw = await SecureStore.getItemAsync(AUTH_USER_KEY);
  if (!raw) return null;
  try {
    const id = (JSON.parse(raw) as { id?: unknown } | null)?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** The signed-in user, and the session generation their session was read in. */
export interface SessionOwner {
  sessionGeneration: number;
  userId: string | null;
}

/**
 * The generation is taken first, before any await, and the user read after.
 * The stored user changes only through a new login, and a login always follows
 * a sign-out that advances the generation, so a write fenced by this
 * generation can never land under a different user than the one returned.
 * Reading the user first would allow the opposite pairing.
 */
export async function readSessionOwner(): Promise<SessionOwner> {
  const sessionGeneration = currentSessionGeneration();
  const userId = await readSignedInUserId();
  return { sessionGeneration, userId };
}

/** Ids of the signed-in user's active approver registrations, from the server. */
export type ListOwnCredentialIds = () => Promise<readonly string[]>;

async function reportClearFailure(error: unknown): Promise<void> {
  const Sentry = await import('@sentry/react-native');
  Sentry.captureException(error, { tags: { area: 'approver-record-clear' } });
}

/**
 * The approver record, for the signed-in user only. Every reader goes through
 * here.
 *
 * The record belongs to the user who registered it: the server binds the
 * credential to that user, so the same user signing back in keeps using it
 * (no new key, no biometric prompt, no new server row). A record owned by
 * anyone else is cleared and never returned. With nobody signed in it is left
 * in place and not returned.
 *
 * A record that names no owner was written by an older build. When
 * `listOwnCredentialIds` is given, the server is asked whether the credential
 * is one of the signed-in user's: if it is, that user is recorded as the owner
 * and the record is returned; if the server answers and does not list it, the
 * record is cleared. When the server cannot be asked, the record is left as it
 * was and not returned, so the next read asks again. Nothing is returned
 * before the answer, and a sign-out while the server is asked leaves the
 * record as it was, unused.
 *
 * Every clear runs on the session commit queue, fenced by the generation the
 * signed-in user was read in, after re-reading the record: a sign-out or a new
 * registration since the first read leaves the record untouched.
 */
/**
 * Thrown by `readApproverCredential` with `throwWhenOwnershipUnavailable`: a
 * record from an older build exists and the server could not be asked whose
 * it is. A caller about to register must not take this as "no record": the
 * key on this phone may still be the one the server holds.
 */
export class ApproverOwnershipUnavailableError extends Error {
  constructor() {
    super('The owner of this phone\'s approver registration could not be checked');
    this.name = 'ApproverOwnershipUnavailableError';
  }
}

export async function readApproverCredential(
  listOwnCredentialIds?: ListOwnCredentialIds,
  options: { throwWhenOwnershipUnavailable?: boolean } = {},
): Promise<ApproverCredential | null> {
  const credentialId = await SecureStore.getItemAsync(APPROVER_CREDENTIAL_ID_KEY);
  if (!credentialId) return null;
  const owner = await SecureStore.getItemAsync(APPROVER_OWNER_KEY);
  const session = await readSessionOwner();
  const signedIn = session.userId;
  if (!signedIn) return null;
  const record = async (): Promise<ApproverCredential> => ({
    credentialId,
    attested: (await SecureStore.getItemAsync(APPROVER_ATTESTED_KEY)) === '1',
  });
  if (owner === signedIn) return record();

  /**
   * On the commit queue: keep the record when it is still `credentialId` and
   * now names the signed-in user, adopt it when `adopt` and it still names no
   * owner, otherwise clear it. A different credential id or owner than the
   * first read saw means a write landed since; the record is left alone.
   */
  const settle = async (adopt: boolean): Promise<ApproverCredential | null> => {
    try {
      const kept = await commitIfCurrent(session.sessionGeneration, async () => {
        if ((await SecureStore.getItemAsync(APPROVER_CREDENTIAL_ID_KEY)) !== credentialId) return false;
        const ownerNow = await SecureStore.getItemAsync(APPROVER_OWNER_KEY);
        if (ownerNow === signedIn) return true;
        if (ownerNow !== owner) return false;
        if (!ownerNow && adopt) {
          await SecureStore.setItemAsync(APPROVER_OWNER_KEY, signedIn);
          return true;
        }
        await clearApproverCredential();
        return false;
      });
      return kept ? record() : null;
    } catch (error) {
      // Not returned either way; the owner check runs again on the next read,
      // and the next registration overwrites the record.
      await reportClearFailure(error);
      return null;
    }
  };

  if (owner || !listOwnCredentialIds) return settle(false);

  let listed: boolean;
  try {
    listed = (await listOwnCredentialIds()).includes(credentialId);
  } catch {
    // No answer is not a "no": leave the record for the next read to ask again.
    if (options.throwWhenOwnershipUnavailable) throw new ApproverOwnershipUnavailableError();
    return null;
  }
  return settle(listed);
}

/**
 * Record a registration. Any previous credential id is removed first, then the
 * attested marker is written in both directions, then the owner, then the new
 * credential id: a process that dies part way leaves no credential id (inert;
 * the next sign-in registers again), never the previous one paired with the
 * new key's marker.
 */
export async function writeApproverCredential(
  record: ApproverCredential & { ownerUserId: string },
): Promise<void> {
  await SecureStore.deleteItemAsync(APPROVER_CREDENTIAL_ID_KEY);
  if (record.attested) {
    await SecureStore.setItemAsync(APPROVER_ATTESTED_KEY, '1');
  } else {
    await SecureStore.deleteItemAsync(APPROVER_ATTESTED_KEY);
  }
  await SecureStore.setItemAsync(APPROVER_OWNER_KEY, record.ownerUserId);
  await SecureStore.setItemAsync(APPROVER_CREDENTIAL_ID_KEY, record.credentialId);
}

/**
 * Forget this install's approver registration. Every delete is attempted; the
 * first failure is rethrown.
 */
export async function clearApproverCredential(): Promise<void> {
  const results = await Promise.allSettled([
    SecureStore.deleteItemAsync(APPROVER_CREDENTIAL_ID_KEY),
    SecureStore.deleteItemAsync(APPROVER_ATTESTED_KEY),
    SecureStore.deleteItemAsync(APPROVER_OWNER_KEY),
  ]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}
