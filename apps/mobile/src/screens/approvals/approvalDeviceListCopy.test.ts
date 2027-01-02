import { describe, expect, it } from 'vitest';
import type { ApprovalDeviceListData } from '../../services/approvals';
import { approvalDeviceListView } from './approvalDeviceListCopy';

const devices = (n: number): ApprovalDeviceListData['devices'] =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i + 1}`, displayName: null, hostname: `host-${i + 1}` }));

const list = (over: Partial<ApprovalDeviceListData> = {}): ApprovalDeviceListData => ({
  orgName: 'Example Org',
  devices: devices(3),
  total: 3,
  notViewable: 0,
  notFound: 0,
  ...over,
});

describe('approvalDeviceListView (#14843)', () => {
  it('names every device of a short removal, preferring the display name', () => {
    const named = devices(3);
    named[0] = { ...named[0]!, displayName: 'Front desk' };
    named[1] = { ...named[1]!, displayName: '  ' };
    expect(approvalDeviceListView(list({ devices: named }), false)).toEqual({
      heading: '3 devices in Example Org:',
      names: 'Front desk, host-2, host-3',
      toggleLabel: null,
      notes: [],
    });
  });

  it('shows ten names and offers the rest past the threshold', () => {
    const long = list({ devices: devices(12), total: 12 });
    const collapsed = approvalDeviceListView(long, false)!;
    expect(collapsed.names).toBe(
      'host-1, host-2, host-3, host-4, host-5, host-6, host-7, host-8, host-9, host-10 and 2 more',
    );
    expect(collapsed.toggleLabel).toBe('Show all');

    const open = approvalDeviceListView(long, true)!;
    expect(open.names!.endsWith('host-11, host-12')).toBe(true);
    expect(open.toggleLabel).toBe('Show fewer');
  });

  it('offers no toggle at exactly ten names', () => {
    expect(approvalDeviceListView(list({ devices: devices(10), total: 10 }), false)!.toggleLabel).toBeNull();
  });

  it('counts hidden and missing devices without naming them', () => {
    const view = approvalDeviceListView(list({ total: 6, notViewable: 2, notFound: 1 }), false)!;
    expect(view.heading).toBe('6 devices in Example Org:');
    expect(view.notes).toEqual([
      'and 2 devices you cannot view',
      '1 device is no longer in this organization',
    ]);
  });

  it('words the counts on their own when no device can be named', () => {
    expect(
      approvalDeviceListView(list({ orgName: null, devices: [], total: 1, notViewable: 1 }), false),
    ).toEqual({ heading: '1 device:', names: null, toggleLabel: null, notes: ['1 device you cannot view'] });
    expect(
      approvalDeviceListView(list({ devices: [], total: 2, notFound: 2 }), false)!.notes,
    ).toEqual(['2 devices are no longer in this organization']);
  });

  it('is nothing for a row that is not a removal', () => {
    expect(approvalDeviceListView(null, false)).toBeNull();
    expect(approvalDeviceListView(undefined, false)).toBeNull();
  });
});
