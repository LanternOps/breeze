import type { Context } from 'hono';
import type { AuthContext } from './auth';
import { sessionHasProvenFactor } from '../services/mfaAssuranceSource';
import {
  consumeStepUpGrant,
  recoveryCredentialMintResourceDigest,
  recoveryKeyRevealResourceDigest,
  validateStepUpGrant,
  type RecoveryCredentialMintResource,
  type RecoveryKeyRevealResource,
  type StepUpGrantBinding,
} from '../services/mfaStepUpGrant';
import { getUserEpochs } from '../services/authEpochs';
import { requireFreshMfaStepUp, userIsMfaProtected } from '../routes/auth/helpers';
import { ENABLE_2FA } from '../routes/auth/schemas';

/**
 * Machine codes on this gate's own refusals, so a client can tell "set up a
 * second factor first" from "confirm your factor" from "this server has
 * two-factor authentication turned off" without parsing the message.
 */
export const MFA_FACTOR_ENROLLMENT_REQUIRED_CODE = 'MFA_FACTOR_ENROLLMENT_REQUIRED';
export const MFA_STEP_UP_REQUIRED_CODE = 'MFA_STEP_UP_REQUIRED';
export const TWO_FACTOR_DISABLED_CODE = 'TWO_FACTOR_DISABLED';

/** The body field a client sends a fresh authenticator code in. */
export const REAUTH_MFA_CODE_FIELD = 'reauthMfaCode';
/**
 * The body field a client sends an operation-bound step-up grant in (minted by
 * POST /auth/mfa/step-up with a TOTP code, a text-message code or a passkey).
 * Distinct from `stepUpGrant`, which the recovery routes already accept for
 * the unattested-restore confirmation.
 */
export const SECOND_FACTOR_GRANT_FIELD = 'secondFactorGrant';

const MAX_CODE_LENGTH = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One per-user attempt budget for codes checked by this gate, shared by every
 * route behind it, so adding a door does not add guesses.
 */
export const PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX = 'proven-factor:mfa-code';

export const PROVEN_FACTOR_ENROLLMENT_MESSAGE =
  'This action requires a second factor on your Breeze account. Set up an authenticator app or passkey in your profile, then try again.';
export const PROVEN_FACTOR_STEP_UP_MESSAGE =
  'This action requires you to confirm a second factor on your Breeze account: an authenticator app code, a passkey or a text-message code. Signing in through single sign-on does not confirm it.';
export const PROVEN_FACTOR_TWO_FACTOR_DISABLED_MESSAGE =
  'This action requires two-factor authentication, which is turned off on this server. An administrator must turn it on before this action can be used.';

/**
 * Whether a second factor Breeze verified when the session signed in still
 * satisfies this gate, or every reveal and mint needs a fresh proof.
 *
 * - `'sign_in'` (the default): a session whose factor Breeze verified at
 *   sign-in passes. A session lineage can carry that proof for up to the
 *   refresh-family lifetime (30 days by default).
 * - `'per_action'`: requires a fresh proof for every action, a step-up grant
 *   or an authenticator code in the request; no sign-in proof counts.
 *
 * Both settings are tested (provenSecondFactor.test.ts).
 */
export type ProvenFactorFreshness = 'sign_in' | 'per_action';
export const PROVEN_FACTOR_FRESHNESS: ProvenFactorFreshness = 'sign_in';

/** True when the session's own sign-in proof satisfies the gate under `freshness`. */
export function sessionProofSatisfiesGate(
  token: { mfa?: boolean; mfa_src?: unknown } | null | undefined,
  freshness: ProvenFactorFreshness = PROVEN_FACTOR_FRESHNESS,
): boolean {
  return freshness === 'sign_in' && sessionHasProvenFactor(token);
}

/** The action a proof is asked for, and exactly what it acts on. */
export type ProvenFactorTarget =
  | { operation: 'recovery_key_reveal'; resource: RecoveryKeyRevealResource }
  | { operation: 'recovery_credential_mint'; resource: RecoveryCredentialMintResource };

function resourceDigest(target: ProvenFactorTarget): `sha256:${string}` {
  return target.operation === 'recovery_key_reveal'
    ? recoveryKeyRevealResourceDigest(target.resource)
    : recoveryCredentialMintResourceDigest(target.resource);
}

type PendingProof = { target: ProvenFactorTarget; spend: () => Promise<boolean> };

/** The proof each request passed the check with, until the route spends it. */
const pendingProofs = new WeakMap<Context, PendingProof>();

async function readProof(c: Context): Promise<{ code: string | null; grant: string | null }> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') return { code: null, grant: null };
  const record = body as Record<string, unknown>;
  const rawCode = record[REAUTH_MFA_CODE_FIELD];
  const trimmed = typeof rawCode === 'string' ? rawCode.trim() : '';
  const code = trimmed.length > 0 && trimmed.length <= MAX_CODE_LENGTH ? trimmed : null;
  const rawGrant = record[SECOND_FACTOR_GRANT_FIELD];
  const grant = typeof rawGrant === 'string' && UUID_RE.test(rawGrant) ? rawGrant : null;
  return { code, grant };
}

function refusal(c: Context, code: string, message: string, target?: ProvenFactorTarget): Response {
  return c.json(
    {
      error: message,
      message,
      code,
      // What a client mints a step-up grant for, sent back verbatim.
      ...(target ? { stepUp: { operation: target.operation, resource: target.resource } } : {}),
    },
    403,
  );
}

/**
 * Require a second factor the caller has PROVEN, whatever the tenant's MFA
 * policy says. Used on routes that hand a person secret material or a
 * credential: revealing a disk-encryption recovery key, and minting a
 * bare-metal recovery token or recovery code.
 *
 * `requireMfa()` is not enough there: its `mfa: true` claim also admits a
 * password-only session when the tenant does not require MFA. This gate
 * accepts exactly three proofs:
 *
 *   1. the session's second factor was verified by Breeze at sign-in
 *      (`mfa_src: 'factor'`, see services/mfaAssuranceSource.ts), while
 *      PROVEN_FACTOR_FRESHNESS is `'sign_in'`;
 *   2. an operation-bound step-up grant in `secondFactorGrant`, minted by
 *      POST /auth/mfa/step-up after a TOTP code, a text-message code or a
 *      passkey, bound to this action, this target, this session and the live
 *      auth/MFA epochs. Validated here; spent by `spendProvenSecondFactor`
 *      at the route's terminal step, so a refusal in between (a limit, a
 *      missing key, the restore integrity confirmation) leaves it unspent; or
 *   3. a fresh authenticator code in `reauthMfaCode`, verified here for the
 *      signed-in user by the same single-use check the approval and
 *      elevation decisions use (`requireFreshMfaStepUp`). The code's time
 *      step is spent here.
 *
 * A session admitted by policy alone, an identity-provider assertion, or a
 * token with no factor source must send a grant or a code. An account with no
 * factor at all is told to set one up; on a deployment with two-factor
 * authentication turned off the answer says so instead. Only interactive user
 * sessions pass: API keys, MCP grants and automation never do.
 *
 * Call it after the route has confirmed the caller can reach the target (so a
 * code is never spent on a target the caller cannot act on) and before any
 * rate-limit budget the route spends. Returns null when the caller may
 * proceed; the route must then call `spendProvenSecondFactor` immediately
 * before it produces the secret.
 */
export async function checkProvenSecondFactor(c: Context, target: ProvenFactorTarget): Promise<Response | null> {
  const auth = c.get('auth') as AuthContext | undefined;
  if (!auth) {
    return c.json({ error: 'Not authenticated' }, 401);
  }
  // Same test as isInteractiveUserSession (middleware/auth.ts), inlined so
  // this module does not import the auth middleware at runtime.
  if (auth.principal?.kind !== 'user_session') {
    return c.json({ error: 'Interactive user session required' }, 403);
  }

  const userId = auth.user.id;
  // A sign-in factor or a fresh code is spent only while the epochs the
  // session was authenticated under are still live: a factor reset, password
  // change or sign-out everywhere that lands between this check and the
  // route's terminal step refuses it. An unreadable user refuses the spend.
  const sessionAep = auth.token?.aep;
  const sessionMep = auth.token?.mep;
  const spendWhileSessionEpochsLive = async (): Promise<boolean> => {
    if (typeof sessionAep !== 'number' || typeof sessionMep !== 'number') return false;
    const current = await getUserEpochs(userId);
    return !!current && current.authEpoch === sessionAep && current.mfaEpoch === sessionMep;
  };

  if (sessionProofSatisfiesGate(auth.token)) {
    pendingProofs.set(c, { target, spend: spendWhileSessionEpochsLive });
    return null;
  }

  const proof = await readProof(c);

  if (proof.grant) {
    const epochs = await getUserEpochs(userId);
    const sid = auth.token?.sid;
    if (!epochs || !sid) {
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }
    const binding: StepUpGrantBinding = {
      userId,
      operation: target.operation,
      authEpoch: epochs.authEpoch,
      mfaEpoch: epochs.mfaEpoch,
      sid,
      resourceDigest: resourceDigest(target),
    };
    // Missing, stale, replayed and mismatched grants are one answer: the
    // step-up request below.
    const grant = proof.grant;
    if (await validateStepUpGrant(grant, binding)) {
      // The terminal step reads the epochs again, so a password, session or
      // factor change that lands between this check and the spend leaves the
      // grant unspendable. An unreadable user refuses the spend.
      const spend = async (): Promise<boolean> => {
        const current = await getUserEpochs(userId);
        if (!current) return false;
        return consumeStepUpGrant(grant, { ...binding, authEpoch: current.authEpoch, mfaEpoch: current.mfaEpoch });
      };
      pendingProofs.set(c, { target, spend });
      return null;
    }
  }

  if (!(await userIsMfaProtected(userId))) {
    return ENABLE_2FA
      ? refusal(c, MFA_FACTOR_ENROLLMENT_REQUIRED_CODE, PROVEN_FACTOR_ENROLLMENT_MESSAGE, target)
      : refusal(c, TWO_FACTOR_DISABLED_CODE, PROVEN_FACTOR_TWO_FACTOR_DISABLED_MESSAGE);
  }

  if (proof.code) {
    // 400, not 401, on a wrong code: a 401 reads to the web client as an
    // expired session.
    const rejected = await requireFreshMfaStepUp(c, userId, proof.code, PROVEN_FACTOR_CODE_RATE_LIMIT_PREFIX, {
      rejectionStatus: 400,
    });
    if (rejected) return rejected;
    pendingProofs.set(c, { target, spend: spendWhileSessionEpochsLive });
    return null;
  }

  // With two-factor authentication turned off no grant can be minted and no
  // factor enrolled, so asking for either would be an instruction the caller
  // cannot follow.
  return ENABLE_2FA
    ? refusal(c, MFA_STEP_UP_REQUIRED_CODE, PROVEN_FACTOR_STEP_UP_MESSAGE, target)
    : refusal(c, TWO_FACTOR_DISABLED_CODE, PROVEN_FACTOR_TWO_FACTOR_DISABLED_MESSAGE);
}

/**
 * Spend the proof `checkProvenSecondFactor` accepted for this request. Call it
 * immediately before the route produces the secret. Returns null when spent;
 * otherwise (a grant replayed or revoked since the check, or no check ran for
 * this request) the step-up refusal, and the route must stop.
 */
export async function spendProvenSecondFactor(c: Context): Promise<Response | null> {
  const pending = pendingProofs.get(c);
  pendingProofs.delete(c);
  if (pending && (await pending.spend())) return null;
  return refusal(c, MFA_STEP_UP_REQUIRED_CODE, PROVEN_FACTOR_STEP_UP_MESSAGE, pending?.target);
}
