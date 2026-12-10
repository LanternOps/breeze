import { createHash, timingSafeEqual, type KeyObject } from 'node:crypto';
import { importJWK, jwtVerify, type CryptoKey, type JWK } from 'jose';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BODY_DIGEST = /^[A-Za-z0-9_-]{43}$/;
const MAX_TOKEN_LIFETIME_SECONDS = 60;

export type ExecutorOperation =
  | 'verify-identity'
  | 'retest'
  | 'read-action'
  | 'sync-action';

export interface InternalRequestAuthenticationInput {
  authorization: string | undefined;
  operation: ExecutorOperation;
  rawBody: Uint8Array;
}

export interface InternalRequestAuthentication {
  correlationId: string;
}

/** Allows EdDSA request auth to be replaced with workload identity later. */
export interface InternalRequestAuthenticator {
  verify(input: InternalRequestAuthenticationInput): Promise<InternalRequestAuthentication>;
}

export class InternalRequestAuthenticationError extends Error {
  readonly code = 'internal_request_unauthorized' as const;

  constructor() {
    super('internal_request_unauthorized');
    this.name = 'InternalRequestAuthenticationError';
  }
}

/**
 * Records each accepted token id until the token expires, so one signed
 * request cannot be presented twice to this process. The store lives in this
 * process's memory: with several replicas behind a load balancer, a token can
 * be accepted once per replica within its lifetime (at most
 * MAX_TOKEN_LIFETIME_SECONDS), and a restart forgets every recorded id.
 */
export interface JtiReplayGuard {
  /**
   * Records `jti` until `expiresAtSeconds`. False when it is already recorded
   * and unexpired, or when the store is full of unexpired ids.
   */
  claim(jti: string, expiresAtSeconds: number, nowSeconds: number): boolean;
  size(): number;
}

/**
 * Upper bound on recorded ids. An id is recorded only after its signature
 * verified, so only the control plane fills the store, at its own request
 * rate × the token lifetime; this is far above that and keeps memory bounded
 * (a few MB) if something goes wrong.
 */
export const DEFAULT_JTI_REPLAY_MAX_ENTRIES = 50_000;

/** A full store is reported at most once per this many seconds. */
const FULL_REPORT_INTERVAL_SECONDS = 60;

export interface JtiReplayGuardOptions {
  maxEntries?: number;
  /** Called when a token is refused because the store is full of unexpired ids. */
  report?: (state: { size: number; maxEntries: number }) => void;
}

function reportFullStore(state: { size: number; maxEntries: number }): void {
  console.error(
    `[m365-graph-read-executor] internal request token store is full (${state.size}/${state.maxEntries} unexpired ids); `
    + 'refusing new requests until recorded tokens expire',
  );
}

export function createInMemoryJtiReplayGuard(options: JtiReplayGuardOptions = {}): JtiReplayGuard {
  const maxEntries = options.maxEntries ?? DEFAULT_JTI_REPLAY_MAX_ENTRIES;
  const report = options.report ?? reportFullStore;
  // Insertion order: a re-recorded id is deleted first so it moves to the end.
  // Lifetimes are nearly equal, so the head is (almost always) the oldest expiry.
  const seen = new Map<string, number>();
  let lastFullReport = Number.NEGATIVE_INFINITY;

  /** Drops expired ids from the head (oldest first) until an unexpired one. */
  function dropExpiredHead(nowSeconds: number): void {
    for (const [jti, expiresAt] of seen) {
      if (expiresAt > nowSeconds) return;
      seen.delete(jti);
    }
  }

  /** At the cap: drops every expired id, wherever it sits. Never an unexpired one. */
  function dropAllExpired(nowSeconds: number): void {
    for (const [jti, expiresAt] of seen) {
      if (expiresAt <= nowSeconds) seen.delete(jti);
    }
  }

  return {
    claim(jti, expiresAtSeconds, nowSeconds) {
      dropExpiredHead(nowSeconds);
      const recorded = seen.get(jti);
      // Held while exp > now; the token verifier refuses exp <= now on the
      // same clock, so an id is let go only once its token cannot verify.
      if (recorded !== undefined && recorded > nowSeconds) return false;
      if (recorded !== undefined) seen.delete(jti);
      if (seen.size >= maxEntries) dropAllExpired(nowSeconds);
      if (seen.size >= maxEntries) {
        if (nowSeconds - lastFullReport >= FULL_REPORT_INTERVAL_SECONDS) {
          lastFullReport = nowSeconds;
          report({ size: seen.size, maxEntries });
        }
        return false;
      }
      seen.set(jti, expiresAtSeconds);
      return true;
    },
    size() {
      return seen.size;
    },
  };
}

interface EdDsaAuthenticatorConfig {
  publicJwk: JWK;
  kid: string;
  currentDate?: () => Date;
  /** Defaults to a store in this process's memory, owned by this authenticator. */
  replayGuard?: JtiReplayGuard;
}

function unauthorized(): InternalRequestAuthenticationError {
  return new InternalRequestAuthenticationError();
}

function exactBearerToken(value: string | undefined): string {
  if (!value || !value.startsWith('Bearer ')) throw unauthorized();
  const token = value.slice('Bearer '.length);
  if (!token || token.includes(' ') || token.includes('\t') || token.includes('\n')) {
    throw unauthorized();
  }
  return token;
}

function bodyDigest(rawBody: Uint8Array): string {
  return createHash('sha256').update(rawBody).digest('base64url');
}

function digestMatches(actual: string, claimed: unknown): boolean {
  if (typeof claimed !== 'string' || !BODY_DIGEST.test(claimed)) return false;
  const actualBytes = Buffer.from(actual, 'base64url');
  const claimedBytes = Buffer.from(claimed, 'base64url');
  return actualBytes.length === claimedBytes.length && timingSafeEqual(actualBytes, claimedBytes);
}

export async function createEdDsaInternalRequestAuthenticator(
  config: EdDsaAuthenticatorConfig,
): Promise<InternalRequestAuthenticator> {
  let verificationKey: CryptoKey | KeyObject | Uint8Array;
  try {
    verificationKey = await importJWK(config.publicJwk, 'EdDSA');
  } catch {
    throw unauthorized();
  }
  const replayGuard = config.replayGuard ?? createInMemoryJtiReplayGuard();

  return {
    async verify(input) {
      try {
        const token = exactBearerToken(input.authorization);
        const currentDate = config.currentDate?.() ?? new Date();
        const { payload, protectedHeader } = await jwtVerify(token, verificationKey, {
          algorithms: ['EdDSA'],
          issuer: 'breeze-api',
          audience: 'm365-graph-read-executor',
          subject: 'breeze-control-plane',
          currentDate,
          requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'jti'],
        });
        if (
          protectedHeader.kid !== config.kid
          || payload.iss !== 'breeze-api'
          || payload.aud !== 'm365-graph-read-executor'
          || payload.sub !== 'breeze-control-plane'
          || !Number.isSafeInteger(payload.iat)
          || !Number.isSafeInteger(payload.exp)
          || (payload.exp as number) <= (payload.iat as number)
          || (payload.exp as number) - (payload.iat as number) > MAX_TOKEN_LIFETIME_SECONDS
          || (payload.iat as number) > Math.floor(currentDate.getTime() / 1_000)
          || Math.floor(currentDate.getTime() / 1_000) - (payload.iat as number) > MAX_TOKEN_LIFETIME_SECONDS
          || typeof payload.jti !== 'string'
          || !UUID.test(payload.jti)
          || payload.operation !== input.operation
          || typeof payload.correlationId !== 'string'
          || !UUID.test(payload.correlationId)
          || !digestMatches(bodyDigest(input.rawBody), payload.bodySha256)
        ) {
          throw unauthorized();
        }
        // Recorded only after every other check passed, so a request that
        // fails verification never spends a token id. The clock is read again
        // here: the signature check awaits, and a token that expired during it
        // could have been dropped from the store by another request already,
        // so it is refused rather than recorded afresh.
        const freshDate = config.currentDate?.() ?? new Date();
        const nowSeconds = Math.floor(freshDate.getTime() / 1_000);
        if ((payload.exp as number) <= nowSeconds) throw unauthorized();
        if (!replayGuard.claim(payload.jti, payload.exp as number, nowSeconds)) {
          throw unauthorized();
        }
        return { correlationId: payload.correlationId };
      } catch {
        throw unauthorized();
      }
    },
  };
}
