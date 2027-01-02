import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AiApprovalDialog from './AiApprovalDialog';
import { navigateTo } from '@/lib/navigation';

const h = vi.hoisted(() => ({ may: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.may && r === 'devices' && a === 'read' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
beforeEach(() => { h.may = true; });

// #14795: the chat card of an assistant removal names the devices it is for (from the server's `deviceList`,
// named under the chat caller's access) instead of leaving only raw device ids in the collapsed parameters.

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const deviceId = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const devices = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: deviceId(i + 1),
  displayName: i % 2 === 0 ? `Front desk ${String(i + 1).padStart(2, '0')}` : null,
  hostname: `host-${String(i + 1).padStart(2, '0')}`,
}));

function removalCard(deviceList: Record<string, unknown> | undefined, count: number) {
  return (
    <AiApprovalDialog
      onApprove={vi.fn()}
      onReject={vi.fn()}
      toolName="manage_software_inventory"
      description="Manage software inventory: remove"
      input={{ action: 'remove', softwareName: 'Zoom', deviceIds: Array.from({ length: count }, (_, i) => deviceId(i + 1)) }}
      {...(deviceList ? { deviceList: deviceList as never } : {})}
    />
  );
}

describe('AiApprovalDialog — an assistant removal names its devices (#14795)', () => {
  it('names one device with its organization, outside the collapsed parameters', () => {
    render(removalCard({ orgName: 'Acme Dental', devices: devices(1), total: 1, notViewable: 0, notFound: 0 }, 1));
    const list = screen.getByTestId('ai-approval-device-list');
    expect(list).toHaveTextContent('1 device in Acme Dental');
    expect(list).toHaveTextContent('Front desk 01');
    expect(list.closest('details')).toBeNull();
    expect(list.textContent).not.toMatch(UUID_IN_TEXT);
  });

  it('caps 12 devices at 10 names with "and 2 more" and a Show all toggle, and counts what the caller cannot view', () => {
    render(removalCard({ orgName: 'Acme Dental', devices: devices(12), total: 14, notViewable: 2, notFound: 0 }, 14));
    const list = screen.getByTestId('ai-approval-device-list');
    expect(list).toHaveTextContent('14 devices in Acme Dental');
    expect(list).toHaveTextContent('and 2 more');
    expect(list).not.toHaveTextContent('host-12');
    expect(list).toHaveTextContent('and 2 devices you cannot view');
    fireEvent.click(within(list).getByRole('button', { name: 'Show all' }));
    expect(list).toHaveTextContent('host-12');
  });

  it('each name opens its device in this tab, as the other links of a message do', () => {
    render(removalCard({ orgName: 'Acme Dental', devices: devices(2), total: 2, notViewable: 0, notFound: 0 }, 2));
    const links = within(screen.getByTestId('ai-approval-device-list')).getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')]))
      .toEqual([['Front desk 01', `/devices/${deviceId(1)}`], ['host-02', `/devices/${deviceId(2)}`]]);
    expect(links[0]).not.toHaveAttribute('target');
    fireEvent.click(links[1]!);
    expect(navigateTo).toHaveBeenCalledExactlyOnceWith(`/devices/${deviceId(2)}`);
  });

  it('names the devices as text for a person who may not open them', () => {
    h.may = false;
    render(removalCard({ orgName: 'Acme Dental', devices: devices(2), total: 2, notViewable: 0, notFound: 0 }, 2));
    const list = screen.getByTestId('ai-approval-device-list');
    expect(list).toHaveTextContent('Front desk 01, host-02');
    expect(within(list).queryByRole('link')).toBeNull();
  });

  it('shows no list when the server sent none', () => {
    render(removalCard(undefined, 1));
    expect(screen.queryByTestId('ai-approval-device-list')).toBeNull();
  });
});
