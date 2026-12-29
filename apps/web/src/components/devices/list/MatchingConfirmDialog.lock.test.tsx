import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { LOCK_MIN_AGENT_VERSION, LOCK_OFFLINE_WAIT_MINUTES } from '@breeze/shared';
import { MatchingConfirmDialog } from './MatchingConfirmDialog';
import type { DeviceAction } from './deviceActions';
import type { MatchingResolution } from '../../shared/list/types';

const action = { id: 'lock', label: 'Lock', confirm: 'none' } as unknown as DeviceAction;

describe('MatchingConfirmDialog: devices Lock skips (#14375)', () => {
  it('lists macOS, any other OS and old agents, each with its count, and names the minimum version', () => {
    const resolution: MatchingResolution = {
      eligibleIds: ['a'],
      eligibleCount: 1,
      maxTargets: 500,
      overCap: false,
      blockReason: null,
      skipped: { lockMacos: 2, lockOsNotSupported: 1, lockAgentUpgrade: 3 },
      deviceReportedFields: [],
    };
    render(<MatchingConfirmDialog action={action} resolution={resolution} onClose={() => {}} onConfirm={() => {}} testId="m" />);
    expect(screen.getByTestId('m-skipped-lockMacos')).toHaveTextContent('Lock is not supported on macOS: 2');
    const other = screen.getByTestId('m-skipped-lockOsNotSupported');
    expect(other).toHaveTextContent('Lock is not supported on this device: 1');
    expect(other.textContent).not.toContain('macOS');
    expect(screen.getByTestId('m-skipped-lockAgentUpgrade')).toHaveTextContent(`Agent older than ${LOCK_MIN_AGENT_VERSION}: 3`);
  });

  const resolution: MatchingResolution = {
    eligibleIds: ['a', 'b'],
    eligibleCount: 2,
    maxTargets: 500,
    overCap: false,
    blockReason: null,
    skipped: {},
    deviceReportedFields: [],
  };
  const offlineSentence = `An offline device is locked only if it reconnects within ${LOCK_OFFLINE_WAIT_MINUTES} minutes; after that the lock expires and never runs.`;

  // Lab D3: the per-page Lock confirm said this; the select-all-matching one did not.
  it('says an offline device is locked only if it reconnects within the wait, like the per-page confirm', () => {
    render(<MatchingConfirmDialog action={action} resolution={resolution} onClose={() => {}} onConfirm={() => {}} testId="m" />);
    expect(screen.getByTestId('m-lock-offline')).toHaveTextContent(offlineSentence);
  });

  it('does not add the sentence to other actions', () => {
    const reboot = { id: 'reboot', label: 'Reboot', confirm: 'none' } as unknown as DeviceAction;
    render(<MatchingConfirmDialog action={reboot} resolution={resolution} onClose={() => {}} onConfirm={() => {}} testId="m" />);
    expect(screen.queryByTestId('m-lock-offline')).toBeNull();
  });

  // #14905: the server does not say how many of them are online, so the sentence names no number.
  it.each([['reboot', true], ['reboot-safe-mode', false]])('%s: says that a device that is not online waits: %s', (id, says) => {
    render(<MatchingConfirmDialog action={{ ...action, id, label: id } as DeviceAction} resolution={resolution} onClose={() => {}} onConfirm={() => {}} testId="m" />);
    const sentence = screen.queryByTestId('m-reboot-offline');
    if (!says) expect(sentence).toBeNull();
    else {
      expect(sentence).toHaveTextContent('If a device is not online, its reboot is queued and runs when the device checks in again. '
        + "Until then, you can cancel it under Queued actions on the device's Overview tab. If a device stays away too long, its reboot does not run. On a quarantined device it runs only after somebody approves the device.");
    }
  });
});
