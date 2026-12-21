import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { SOFTWARE_REMOVAL_TARGET_STATUSES, type DeviceListSoftwareRemovalProjection } from '@breeze/shared';
import { summary } from '../../devices/list/deviceListTestKit';
import type { DeviceRow } from '../../../lib/deviceList/types';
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

  it('draws a dash for a device no removal targeted', () => {
    expect(cell(row(null)).text).toBe('-');
    expect(cell(row({ status: null })).text).toBe('-');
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

  it('offers a filter on the removal state with a label for every state', () => {
    const [field] = softwareRemovalFilterFields(i18n.t.bind(i18n) as never);
    expect(field).toMatchObject({ key: 'softwareRemoval.status', type: 'enum', label: 'Removal' });
    expect(field!.enumValues).toEqual([...SOFTWARE_REMOVAL_TARGET_STATUSES]);
    for (const status of SOFTWARE_REMOVAL_TARGET_STATUSES) {
      expect(field!.enumLabels?.[status]).toBeTruthy();
      expect(field!.enumLabels?.[status]).not.toContain('software.removal');
    }
    expect(field!.operators).toEqual(['in', 'notIn', 'equals', 'notEquals', 'isNull', 'isNotNull']);
  });
});
