import { formatDateTime } from '@/lib/dateTimeFormat';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { SOFTWARE_REMOVAL_DEVICE_STATES, shortenSoftwareRemovalReason, type DeviceListSoftwareRemovalProjection } from '@breeze/shared';
import { summary } from '../../devices/list/deviceListTestKit';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { LONG_NO_SILENT_UNINSTALLER_REASON } from './longReason.fixture';
import {
  SOFTWARE_REMOVAL_COLUMN_ID,
  removalHint,
  softwareRemovalColumn,
  softwareRemovalFilterFields,
  softwareRemovalInclude,
} from './removalColumn';

const row = (removal: Partial<DeviceListSoftwareRemovalProjection> | null, status: DeviceRow['status'] = 'online'): DeviceRow =>
  summary(1, {
    status,
    projections: removal === null ? {} : { softwareRemoval: { status: null, runId: null, reason: null, completedAt: null, ...removal } },
  });

function cell(r: DeviceRow) {
  const { unmount } = render(<>{softwareRemovalColumn().cell(r)}</>);
  const node = screen.getByTestId('software-removal-state');
  const out = { text: node.textContent ?? '', title: node.getAttribute('title') };
  unmount();
  return out;
}

describe('the Removal column', () => {
  it('the Removal column shows each state with the hint and the raw reason in its title', () => {
    expect(cell(row({ status: 'queued' }))).toEqual({ text: 'Queued', title: null });
    expect(cell(row({ status: 'queued' }, 'offline')).text).toBe('Waiting for device');
    expect(cell(row({ status: 'running' })).text).toBe('Removing');
    expect(cell(row({ status: 'uninstalled' })).text).toBe('Uninstalled, waiting for inventory');
    expect(cell(row({ status: 'removed' })).text).toBe('Removed');
    expect(cell(row({ status: 'still_present' })).text).toBe('Still present');
    expect(cell(row({ status: 'skipped', reason: 'already_queued' })).text).toBe('Skipped');

    const silent = 'Zoom is not a Windows Installer entry and declares no QuietUninstallString; refusing to guess silent switches';
    expect(cell(row({ status: 'failed', reason: silent }))).toEqual({
      text: 'FailedNo silent uninstaller: remove it by hand or with a script',
      title: silent,
    });
    expect(cell(row({ status: 'failed', reason: 'exit status 1' }))).toEqual({ text: 'Failed', title: 'exit status 1' });
    expect(cell(row({ status: 'expired', reason: 'Command expired before delivery' })).text)
      .toBe('ExpiredThe device did not check in before the command expired');
    expect(cell(row({ status: 'cancelled', reason: 'The device is no longer in this organization' })).text)
      .toBe('CancelledThe device is no longer in this organization');
  });

  it('a reason the server cut for its length still gets its hint (#14839)', () => {
    // As the API stores it (REMOVAL_RESULT_SUMMARY_MAX).
    const stored = shortenSoftwareRemovalReason(LONG_NO_SILENT_UNINSTALLER_REASON, 500);
    expect(stored).not.toBe(LONG_NO_SILENT_UNINSTALLER_REASON);

    expect(cell(row({ status: 'failed', reason: stored })))
      .toEqual({ text: 'FailedNo silent uninstaller: remove it by hand or with a script', title: stored });
  });

  it('draws a dash for a device no removal targeted', () => {
    expect(cell(row(null)).text).toBe('-');
    expect(cell(row({ status: null })).text).toBe('-');
  });

  it('a device where the application came back reads Found again, not Removed (#14796)', () => {
    expect(cell(row({ status: 'found_again' })).text).toBe('Found again');
  });

  it('shows the automatic uninstall, alone or under the state of a person\'s removal (#14796)', () => {
    expect(cell(row({ status: null, automatic: 'queued' })).text).toBe('Automatic uninstall queued');
    expect(cell(row({ status: null, automatic: 'running' })).text).toBe('Automatic uninstall running');
    expect(cell(row({ status: 'found_again', automatic: 'failed' })).text).toBe('Found againAutomatic uninstall failed');
  });

  it('says the automatic uninstall waits for a maintenance window, and until when (#14841)', () => {
    const automaticUntil = '2026-12-22T14:00:00.000Z';
    expect(cell(row({ status: null, automatic: 'waiting', automaticUntil })).text)
      .toBe(`Automatic uninstall waiting for a maintenance windowWindow ends ${formatDateTime(automaticUntil)}`);
    expect(cell(row({ status: null, automatic: 'waiting', automaticUntil: null })).text).toBe('Automatic uninstall waiting for a maintenance window');
    const [, automatic] = softwareRemovalFilterFields(i18n.t.bind(i18n) as never);
    expect(automatic!.enumLabels?.waiting).toBe('Waiting for a maintenance window');
  });

  it('derives a hint only from reasons it recognizes', () => {
    expect(removalHint('failed', 'Access is denied.')).toBe('accessDenied');
    expect(removalHint('failed', 'removed the machine-wide Uninstall entries for "Zoom", but it is still present in this device\'s software inventory')).toBe('stillPresent');
    expect(removalHint('failed', 'software uninstall unsupported on freebsd')).toBe('unsupported');
    expect(removalHint('failed', 'command timed out')).toBe('timedOut');
    expect(removalHint('failed', 'something else')).toBeNull();
    expect(removalHint('failed', null)).toBeNull();
    expect(removalHint('removed', 'Access is denied.')).toBeNull();
  });

  it('asks for the softwareRemoval projection of the application and exports its status', () => {
    expect(softwareRemovalInclude('Tool', null)).toEqual({ name: 'softwareRemoval', args: { name: 'Tool', vendor: '' } });
    expect(softwareRemovalInclude('Zoom', 'Zoom Video')).toEqual({ name: 'softwareRemoval', args: { name: 'Zoom', vendor: 'Zoom Video' } });
    const column = softwareRemovalColumn();
    expect(column.id).toBe(SOFTWARE_REMOVAL_COLUMN_ID);
    expect(column.label).toBe('Removal');
    expect(column.exportProjection).toEqual({ projection: 'softwareRemoval', field: 'status' });
    expect(column.exportValue?.(row({ status: 'failed' }))).toBe('failed');
  });

  it('offers filters on the removal state and the automatic uninstall, with a label for every value', () => {
    const [state, automatic] = softwareRemovalFilterFields(i18n.t.bind(i18n) as never);
    expect(state).toMatchObject({ key: 'softwareRemoval.status', type: 'enum', label: 'Removal' });
    // The list holds devices that report the application, so "removed" never matches one.
    expect(state!.enumValues).toEqual(SOFTWARE_REMOVAL_DEVICE_STATES.filter((s) => s !== 'removed'));
    expect(automatic).toMatchObject({ key: 'softwareRemoval.automatic', type: 'enum', label: 'Automatic uninstall' });
    expect(automatic!.enumValues).toEqual(['queued', 'waiting', 'running', 'failed']);
    for (const [field, values] of [[state!, SOFTWARE_REMOVAL_DEVICE_STATES], [automatic!, ['queued', 'waiting', 'running', 'failed']]] as const) {
      for (const value of values) {
        expect(field.enumLabels?.[value]).toBeTruthy();
        expect(field.enumLabels?.[value]).not.toContain('software.removal');
      }
      expect(field.operators).toEqual(['in', 'notIn', 'equals', 'notEquals', 'isNull', 'isNotNull']);
    }
  });
});
