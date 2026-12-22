import { describe, expect, it } from 'vitest';
import { OUTCOME_FAILURE_CLASSES, type OutcomeFailureClass } from '@breeze/shared';
import { WINGET_CODES, classifyOutcomeFailure } from './patchFailureClass';

const fromCode = (wingetCode: string | null, installerExitCode: number | null = null) =>
  classifyOutcomeFailure({ wingetCode, installerExitCode, timedOut: false });

describe('classifyOutcomeFailure (#14129)', () => {
  const cases: Array<[OutcomeFailureClass, () => OutcomeFailureClass | null]> = [
    ['installer_failed', () => fromCode(WINGET_CODES.INSTALL_CUSTOM_ERROR, 1603)],
    ['hash_mismatch', () => fromCode(WINGET_CODES.INSTALLER_HASH_MISMATCH)],
    ['download_failed', () => fromCode(WINGET_CODES.DOWNLOAD_FAILED)],
    ['no_applicable_installer', () => fromCode(WINGET_CODES.NO_APPLICABLE_INSTALLER)],
    ['disk_full', () => fromCode(WINGET_CODES.INSTALL_DISK_FULL)],
    ['network', () => fromCode(WINGET_CODES.INSTALL_NO_NETWORK)],
    ['app_in_use', () => fromCode(WINGET_CODES.INSTALL_PACKAGE_IN_USE)],
    ['pending_reboot', () => fromCode(WINGET_CODES.INSTALL_REBOOT_REQUIRED_FOR_INSTALL)],
    ['blocked_by_policy', () => fromCode(WINGET_CODES.INSTALL_BLOCKED_BY_POLICY)],
    ['timed_out', () => classifyOutcomeFailure({ wingetCode: WINGET_CODES.DOWNLOAD_FAILED, installerExitCode: null, timedOut: true })],
    ['unknown', () => fromCode('0x8A15FFFF')],
  ];

  it('covers every class', () => {
    expect(new Set(cases.map(([cls]) => cls))).toEqual(new Set(OUTCOME_FAILURE_CLASSES));
  });

  it.each(cases)('classifies %s', (expected, run) => {
    expect(run()).toBe(expected);
  });

  it('each generic "installer failed" code is installer_failed', () => {
    for (const code of [
      WINGET_CODES.SHELLEXEC_INSTALL_FAILED,
      WINGET_CODES.MSI_INSTALL_FAILED,
      WINGET_CODES.INSTALL_CONTACT_SUPPORT,
      WINGET_CODES.INSTALL_CUSTOM_ERROR,
    ]) {
      expect(fromCode(code, 1603)).toBe('installer_failed');
    }
  });

  it('an installer exit code with no winget code is installer_failed; exit 0 is not a failure', () => {
    expect(fromCode(null, 1603)).toBe('installer_failed');
    expect(fromCode(null, 0)).toBeNull();
  });

  it('is null when nothing failed', () => {
    expect(fromCode(null)).toBeNull();
    expect(fromCode(WINGET_CODES.SUCCESS)).toBeNull();
    expect(fromCode(WINGET_CODES.SUCCESS, 3010)).toBeNull();
    expect(fromCode(WINGET_CODES.UPDATE_NOT_APPLICABLE)).toBeNull();
    expect(fromCode(WINGET_CODES.INSTALL_REBOOT_REQUIRED_TO_FINISH)).toBeNull();
  });

  it('accepts a lower-case code', () => {
    expect(fromCode(WINGET_CODES.INSTALLER_HASH_MISMATCH.toLowerCase())).toBe('hash_mismatch');
  });
});
