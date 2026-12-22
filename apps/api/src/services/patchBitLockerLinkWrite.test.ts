import { describe, expect, it } from 'vitest';
import {
  assertPatchBitLockerLinkWrite,
  PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE,
  PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE,
  PatchBitLockerLinkWriteError,
  patchBitLockerTurnsOn,
  patchSettingsSuspendBitLocker,
} from './patchBitLockerLinkWrite';

const ON = { rebootPolicy: 'always', rebootSuspendBitLocker: true };
const OFF = { rebootPolicy: 'always', rebootSuspendBitLocker: false };

describe('patchSettingsSuspendBitLocker (stored settings, read as the runtime reads them)', () => {
  it('is true only for a stored true', () => {
    expect(patchSettingsSuspendBitLocker(ON)).toBe(true);
    expect(patchSettingsSuspendBitLocker(OFF)).toBe(false);
    expect(patchSettingsSuspendBitLocker({})).toBe(false);
    expect(patchSettingsSuspendBitLocker(null)).toBe(false);
    expect(patchSettingsSuspendBitLocker(undefined)).toBe(false);
  });

  it('a blob that no longer parses resolves to the defaults, so it credits nothing', () => {
    expect(patchSettingsSuspendBitLocker({ ...ON, scheduleTime: 'not-a-time' })).toBe(false);
    expect(patchSettingsSuspendBitLocker({ rebootSuspendBitLocker: 'true' })).toBe(false);
  });
});

describe('patchBitLockerTurnsOn', () => {
  it('is true when the write switches it on where it was not on', () => {
    expect(patchBitLockerTurnsOn(null, ON)).toBe(true);
    expect(patchBitLockerTurnsOn(OFF, ON)).toBe(true);
    expect(patchBitLockerTurnsOn({ ...ON, scheduleTime: 'bad' }, ON)).toBe(true);
  });

  it('reads the sent payload leniently, so an invalid one that asks for it is still judged', () => {
    expect(patchBitLockerTurnsOn(null, { rebootSuspendBitLocker: true, bogus: 1 })).toBe(true);
  });

  it('is false for keeping it on, switching it off, omitting it (replace: off) and a write without settings', () => {
    expect(patchBitLockerTurnsOn(ON, ON)).toBe(false);
    expect(patchBitLockerTurnsOn(ON, OFF)).toBe(false);
    expect(patchBitLockerTurnsOn(ON, { rebootPolicy: 'never' })).toBe(false);
    expect(patchBitLockerTurnsOn(null, OFF)).toBe(false);
    expect(patchBitLockerTurnsOn(null, undefined)).toBe(false);
    expect(patchBitLockerTurnsOn(null, null)).toBe(false);
  });
});

describe('assertPatchBitLockerLinkWrite (the service backstop)', () => {
  it('throws the coded 403 when turning it on is not authorized', () => {
    let thrown: unknown;
    try {
      assertPatchBitLockerLinkWrite({ previous: OFF, next: ON, armAuthorized: false });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(PatchBitLockerLinkWriteError);
    const err = thrown as PatchBitLockerLinkWriteError;
    expect(err.status).toBe(403);
    expect(err.code).toBe(PATCH_BITLOCKER_EXECUTE_REQUIRED_CODE);
    expect(err.body).toEqual({ error: PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE, code: 'patch_bitlocker_execute_required' });
  });

  it('passes an authorized writer, and every write that does not turn it on', () => {
    expect(() => assertPatchBitLockerLinkWrite({ previous: OFF, next: ON, armAuthorized: true })).not.toThrow();
    expect(() => assertPatchBitLockerLinkWrite({ previous: ON, next: ON, armAuthorized: false })).not.toThrow();
    expect(() => assertPatchBitLockerLinkWrite({ previous: ON, next: OFF, armAuthorized: false })).not.toThrow();
    expect(() => assertPatchBitLockerLinkWrite({ previous: null, next: undefined, armAuthorized: false })).not.toThrow();
  });

  it('names the permission and MFA in its message', () => {
    expect(PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE).toMatch(/BitLocker/);
    expect(PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE).toMatch(/devices\.execute/);
    expect(PATCH_BITLOCKER_EXECUTE_REQUIRED_MESSAGE).toMatch(/MFA/);
  });
});
