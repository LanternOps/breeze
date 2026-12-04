/**
 * #12321 — the BitLocker-suspend key is server-only.
 *
 * A Windows agent that understands `suspendBitLocker` on a restart command
 * suspends BitLocker on the system drive before restarting. That lowers disk
 * protection, so the key may only ever be put on a command by the server's own
 * restart rules — never by a route, API client, AI tool or fleet-finding run.
 *
 * This module is the fence. It is applied:
 *  - at every insert lane that takes a caller's payload: `dispatchDeviceCommand`,
 *    `queueCommand`, `insertPreparedCommand` (and the `executeCommand` precheck
 *    before it, for a clean result), `insertQueuedCommandInTransaction`, and the
 *    filesystem-scan continuation's raw fallback insert in
 *    `routes/agents/helpers.ts`, which copies an earlier command's payload;
 *  - when a fleet-finding command run is created; and
 *  - again when a pending row is handed to an agent (`partitionClaimable`), so
 *    a row queued before this fence was deployed is cancelled, not delivered.
 *
 * Contract with the agent: it reads the key at the TOP LEVEL of the payload
 * only. This fence checks the top level only, so an agent that looked for the
 * key anywhere else (a nested object, a script's parameters) would bypass it.
 *
 * No server-side rule adds the key yet, so today every carrier is refused. The
 * key is named in this file only (contract test:
 * `__tests__/restartSuspendKey.contract.test.ts`).
 *
 * The match ignores case and applies the two extra folds Go's encoding/json
 * uses when it decodes into a struct (U+017F long s -> "s", U+212A Kelvin sign
 * -> "k"), so the fence holds however the agent reads the key.
 */
import type { ClaimCancelReason } from './commandClaimEligibility';

/** The top-level payload key a restart command carries to ask for a suspension. */
export const RESTART_SUSPEND_PAYLOAD_KEY = 'suspendBitLocker';

export const RESTART_SUSPEND_NOT_ALLOWED_MESSAGE =
  `Commands may not carry "${RESTART_SUSPEND_PAYLOAD_KEY}": only Breeze's own restart rules can ask a device to suspend BitLocker.`;

/** The claim-time cancel reason for a pending row that carries the key. */
export const RESTART_SUSPEND_CLAIM_CANCEL_REASON = 'restart_suspend_not_allowed' satisfies ClaimCancelReason;

const FOLDED_KEY = foldKey(RESTART_SUSPEND_PAYLOAD_KEY);

/** Case-folds a key the way Go's encoding/json compares struct field names. */
function foldKey(key: string): string {
  return key.replace(/\u017F/g, 's').replace(/\u212A/g, 'k').toLowerCase();
}

/**
 * True when the payload's top level carries the key in any spelling an agent
 * could read as it, whatever its value: a `false` today is a `true` one edit
 * later, and the agent reads only the top level. Arrays and non-objects never
 * carry it.
 */
export function payloadCarriesRestartSuspendKey(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return Object.keys(payload).some((key) => foldKey(key) === FOLDED_KEY);
}

/** Thrown by insert lanes that report refusals by throwing. */
export class RestartSuspendKeyRefusedError extends Error {
  constructor() {
    super(RESTART_SUSPEND_NOT_ALLOWED_MESSAGE);
    this.name = 'RestartSuspendKeyRefusedError';
  }
}

/** Throwing form of the fence, for insert lanes that refuse by throwing. */
export function assertNoRestartSuspendKey(payload: unknown): void {
  if (payloadCarriesRestartSuspendKey(payload)) throw new RestartSuspendKeyRefusedError();
}
