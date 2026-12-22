import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
const dialogProps = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('../../devices/DeviceGroupFormDialog', () => ({
  DeviceGroupFormDialog: (props: Record<string, unknown>) => {
    dialogProps.current = props;
    return props.open ? <div data-testid="device-group-form-dialog-stub" /> : null;
  },
}));
vi.mock('../../devices/partnerGroups', () => ({
  usePartnerGroupCapabilities: () => ({ canCreatePartnerGroup: true, canWritePartnerGroups: true }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r === 'devices' && a === 'write' }),
}));

import TargetPicker from './TargetPicker';

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const POLICY = '11111111-1111-4111-8111-111111111111';

const verdictCalls = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/groups/execution-verdicts');

beforeEach(async () => {
  await i18n.changeLanguage('en');
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/groups/execution-verdicts') {
      return jsonResponse({
        data: [{
          groupId: GROUP,
          execution: { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: GROUP, memberCount: 2 },
          policyEffect: { skips: ['software_policy'], applies: ['patch', 'monitoring'] },
        }],
      });
    }
    return jsonResponse({ data: [{ id: GROUP, name: 'Laptops' }] });
  });
});

function Harness({ policyId = POLICY }: { policyId?: string | null }) {
  const [listed, setListed] = useState<string[]>([]);
  return (
    <>
      <TargetPicker
        owner={{ kind: 'org', orgId: ORG, orgName: 'Acme' }}
        policyId={policyId}
        isListed={(_level, id) => listed.includes(id)}
        onPick={(target) => setListed([target.targetId])}
      />
      <button type="button" onClick={() => setListed([])}>remove</button>
    </>
  );
}

async function pickGroup() {
  fireEvent.click(screen.getByTestId('target-picker-level-device_group'));
  fireEvent.click(await screen.findByTestId(`target-picker-option-${GROUP}`));
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
}

describe('TargetPicker group verdicts', () => {
  it('says which of the policy features skip a picked group, until it is removed', async () => {
    render(<Harness />);
    await pickGroup();

    const notice = screen.getByTestId(`group-execution-notice-${GROUP}`);
    expect(notice.textContent).toContain('Laptops');
    expect(notice.textContent).toContain('will skip this group');
    expect(notice.textContent).toContain('still apply');
    expect(verdictCalls()).toHaveLength(1);
    expect(JSON.parse(verdictCalls()[0]![1].body)).toEqual({ groupIds: [GROUP], policyId: POLICY });

    fireEvent.click(screen.getByText('remove'));
    expect(screen.queryByTestId(`group-execution-notice-${GROUP}`)).toBeNull();
  });

  it('words a refusal that names no deciding group neutrally', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => url === '/groups/execution-verdicts'
      ? jsonResponse({ data: [{
          groupId: GROUP,
          execution: { source: 'refused', reason: 'unavailable', fields: [], memberCount: 2 },
          policyEffect: { skips: ['software_policy'], applies: [] },
        }] })
      : jsonResponse({ data: [{ id: GROUP, name: 'Laptops' }] }));
    render(<Harness />);
    await pickGroup();
    expect(screen.getByTestId(`group-execution-notice-${GROUP}`).textContent).toContain('This group cannot be resolved: it, or a group its rules reference, is not available to you here. Review the groups its rules reference.');
  });

  it('asks nothing for a policy that is not saved yet', async () => {
    render(<Harness policyId={null} />);
    await pickGroup();
    expect(verdictCalls()).toEqual([]);
  });

  it("a created group's execution notice shows, read with the policy id", async () => {
    const CREATED = '33333333-3333-4333-8333-333333333333';
    fetchWithAuth.mockImplementation(async (url: string) => url === '/groups/execution-verdicts'
      ? jsonResponse({ data: [{
          groupId: CREATED,
          execution: { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: CREATED, memberCount: 0 },
          policyEffect: { skips: ['software_policy'], applies: ['patch'] },
        }] })
      : jsonResponse({ data: [{ id: GROUP, name: 'Laptops' }] }));
    render(<Harness />);
    fireEvent.click(screen.getByTestId('target-picker-level-device_group'));
    await screen.findByTestId(`target-picker-option-${GROUP}`);
    fireEvent.click(screen.getByTestId('target-picker-create-group'));
    act(() => (dialogProps.current!.onSaved as (g: Record<string, unknown>) => void)({
      id: CREATED, name: 'Front desk', type: 'dynamic', ownerScope: 'organization',
    }));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

    const notice = screen.getByTestId(`group-execution-notice-${CREATED}`);
    expect(notice.textContent).toContain('Front desk');
    expect(notice.textContent).toContain('will skip this group');
    expect(verdictCalls()).toHaveLength(1);
    expect(JSON.parse(verdictCalls()[0]![1].body)).toEqual({ groupIds: [CREATED], policyId: POLICY });
  });
});
