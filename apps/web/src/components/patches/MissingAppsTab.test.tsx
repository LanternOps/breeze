import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const hosted = vi.hoisted(() => ({ props: null as null | { context: unknown; list: Record<string, any> } }));
vi.mock('../devices/DevicesPage', () => ({
  HostedDeviceList: (props: { context: unknown; list: Record<string, any> }) => {
    hosted.props = props;
    return <div data-testid={props.list.testId} />;
  },
}));
vi.mock('../devices/list/DeviceListScopeGate', () => ({
  DeviceListScopeGate: ({ children }: { children: (c: unknown) => unknown }) => <>{children({ scope: 'partner' })}</>,
}));

import MissingAppsTab from './MissingAppsTab';

describe('MissingAppsTab', () => {
  it('mounts the shared device list locked to devices with an open broken install', () => {
    render(<MissingAppsTab />);
    expect(screen.getByTestId('missing-apps-list')).toBeTruthy();
    expect(hosted.props?.list.preset).toEqual({
      filter: { operator: 'AND', conditions: [{ field: 'hasBrokenInstall', operator: 'equals', value: true }] },
      label: 'App missing after update',
    });
    expect(hosted.props?.list.hashPrefix).toBe('missing');
  });

  // #14618 item 2: the list says which app is missing, not only which device.
  it('reads the brokenInstall projection and adds the Missing app column, shown by default', () => {
    render(<MissingAppsTab />);
    expect(hosted.props?.list.include).toEqual([{ name: 'brokenInstall' }]);
    expect(hosted.props?.list.extraColumns.map((c: { id: string }) => c.id)).toEqual(['missingApp']);
    expect(hosted.props?.list.defaultColumns).toContain('missingApp');
  });
});
