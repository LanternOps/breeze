import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { MatchingConfirmDialog } from './MatchingConfirmDialog';
import type { DeviceAction } from './deviceActions';
import type { MatchingResolution } from '../../shared/list/types';

const action = { id: 'deploy-software', label: 'Deploy software', confirm: 'none' } as unknown as DeviceAction;
const resolution = (fields: string[]): MatchingResolution => ({
  eligibleIds: ['a'],
  eligibleCount: 1,
  maxTargets: 500,
  overCap: false,
  blockReason: null,
  skipped: {},
  deviceReportedFields: fields,
});

describe('MatchingConfirmDialog note for the software fields', () => {
  it('names the application fields in words, not as field keys', () => {
    render(
      <MatchingConfirmDialog
        action={action}
        resolution={resolution(['software.app.installed', 'software.app.version'])}
        onClose={() => {}}
        onConfirm={() => {}}
        testId="m"
      />,
    );
    const note = screen.getByTestId('m-device-reported');
    expect(note).toHaveTextContent('Application installed, Application version');
    expect(note).toHaveTextContent('which devices report about themselves');
    expect(note.textContent).not.toContain('software.app');
  });
});
