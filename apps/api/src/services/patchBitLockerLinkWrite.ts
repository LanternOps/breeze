import { patchInlineSettingsSchema } from '@breeze/shared/validators';

/**
 * BitLocker suspension before restarts (`patch.rebootSuspendBitLocker`,
 * #12321 / #13202): the single write-time rule, shared by the HTTP routes, the
 * AI tools, policy copy and the `addFeatureLink` / `updateFeatureLink` service
 * backstop.
 *
 * When on, Breeze suspends BitLocker on the system drive of the Windows devices
 * the policy reaches just before a restart it sends, so they boot without the
 * startup PIN or key. Turning it on is a device-execution grant, gated exactly
 * like arming vendor updates (`oemUpdatesLinkWrite.ts`): devices.execute + MFA
 * for a person, refused for the assistant. Turning it off, or leaving it off,
 * needs only the normal link write.
 *
 * "Turning on" is judged against what is in effect before the write: the
 * policy's own patch link, else the one it inherits whole from its parent,
 * else nothing. A caller that cannot tell passes null (the strict direction).
 * Patch writes REPLACE the settings, so a payload that omits the key turns it
 * off: that is narrowing, never gated.
 */

export const PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE = 'patch_bitlocker_execute_required' as const;

export const PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE =
  'Turning on BitLocker suspension before restarts needs devices.execute and MFA: Breeze then suspends BitLocker '
  + 'on the Windows devices this policy reaches before each restart it sends, so they start without the startup PIN '
  + 'or key. Turning it off does not.';

export type PatchBitLockerRefusalBody = { error: string; code: typeof PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE };

export const PATCH_BITLOCKER_REFUSAL_BODY: PatchBitLockerRefusalBody = {
  error: PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE,
  code: PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE,
};

export class PatchBitLockerLinkWriteError extends Error {
  readonly status = 403 as const;
  readonly code = PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE;
  readonly body: PatchBitLockerRefusalBody = PATCH_BITLOCKER_REFUSAL_BODY;

  constructor() {
    super(PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE);
    this.name = 'PatchBitLockerLinkWriteError';
  }
}

/**
 * Stored patch settings, read as the runtime reads them
 * (`tryNormalizePatchInlineSettings`): a blob that no longer parses resolves to
 * the defaults, so it is credited with nothing.
 */
export function patchSettingsSuspendBitLocker(settings: unknown): boolean {
  const parsed = patchInlineSettingsSchema.safeParse(settings ?? {});
  return parsed.success && parsed.data.rebootSuspendBitLocker === true;
}

/** A payload about to be written, read leniently so authorization runs before validation. */
function requestSuspendsBitLocker(next: unknown): boolean {
  return next !== null
    && typeof next === 'object'
    && !Array.isArray(next)
    && (next as { rebootSuspendBitLocker?: unknown }).rebootSuspendBitLocker === true;
}

/**
 * True when a write of `next` (undefined: settings not part of the write)
 * switches suspension on where `previous`, the settings in effect before,
 * did not have it on.
 */
export function patchBitLockerTurnsOn(previous: unknown, next: unknown): boolean {
  return next !== undefined && requestSuspendsBitLocker(next) && !patchSettingsSuspendBitLocker(previous);
}

export type PatchBitLockerLinkWriteInput = {
  /** The settings in effect before the write (own link, else inherited, else null). */
  previous: unknown;
  /** `undefined` = settings not part of this write. */
  next: unknown;
  armAuthorized: boolean;
};

/** Throwing form for the service backstop. */
export function assertPatchBitLockerLinkWrite(input: PatchBitLockerLinkWriteInput): void {
  if (!input.armAuthorized && patchBitLockerTurnsOn(input.previous, input.next)) {
    throw new PatchBitLockerLinkWriteError();
  }
}
