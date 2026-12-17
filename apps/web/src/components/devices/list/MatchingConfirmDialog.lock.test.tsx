import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { LOCK_MIN_AGENT_VERSION } from '@breeze/shared';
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
});
