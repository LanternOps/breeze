import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { MatchingConfirmDialog } from './MatchingConfirmDialog';
import type { DeviceAction } from './deviceActions';
import type { MatchingResolution } from '../../shared/list/types';

const action = { id: 'patch-install', label: 'Install patches', confirm: 'none' } as unknown as DeviceAction;

describe('MatchingConfirmDialog: devices Install patches skips (#14586)', () => {
  it('counts the devices with nothing to install apart from the ones it takes', () => {
    const resolution: MatchingResolution = {
      eligibleIds: ['a', 'b'],
      eligibleCount: 2,
      maxTargets: 100,
      overCap: false,
      blockReason: null,
      skipped: { noApprovedPatches: 3, decommissioned: 1 },
      deviceReportedFields: [],
    };
    render(<MatchingConfirmDialog action={action} resolution={resolution} onClose={() => {}} onConfirm={() => {}} testId="m" />);
    expect(screen.getByTestId('m-skipped-noApprovedPatches')).toHaveTextContent('No approved patches to install: 3');
    expect(screen.getByTestId('m-skipped-decommissioned')).toHaveTextContent('Removed: 1');
  });
});
