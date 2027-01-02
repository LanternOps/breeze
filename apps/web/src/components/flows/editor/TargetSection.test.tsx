/**
 * #14684: the flow editor's device groups on a flow for all organizations.
 * The real DeviceTargetSelector renders; the wrapper only records its props.
 */
import type { ComponentProps } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentTargetConfig } from '@breeze/shared';
import type { DeviceTargetSelectorProps } from '../../filters/DeviceTargetSelector';

const seen: { props?: DeviceTargetSelectorProps } = {};
const fetchWithAuth = vi.fn();

vi.mock('../../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('../../filters/DeviceTargetSelector', async (original) => {
  const { DeviceTargetSelector } = await original<typeof import('../../filters/DeviceTargetSelector')>();
  return {
    DeviceTargetSelector: (props: DeviceTargetSelectorProps) => {
      seen.props = props;
      return <DeviceTargetSelector {...props} />;
    },
  };
});

import { TargetSection } from './TargetSection';

const ORG = '11111111-1111-4111-8111-111111111111';
const LISTED = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';

function section(over: Partial<ComponentProps<typeof TargetSection>> = {}) {
  return (
    <TargetSection
      triggers={[{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }]}
      target={{ kind: 'target', target: { type: 'all' } }}
      onChange={vi.fn()}
      partnerWide={false}
      orgId={ORG}
      needsChoice={false}
      onConfirm={vi.fn()}
      {...over}
    />
  );
}
const groupsTarget = (groupIds: string[]) => ({ kind: 'target' as const, target: { type: 'groups', groupIds } as DeploymentTargetConfig });
const picks = () => ['all', 'manual', 'groups', 'filter'].filter((m) => screen.queryByTestId(`flow-form-target-pick-${m}`));

beforeEach(() => {
  seen.props = undefined;
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) =>
    new Response(JSON.stringify(url.startsWith('/device-groups') ? { groups: [{ id: LISTED, name: 'Servers' }] } : { data: [] }), { status: 200 }));
});
afterEach(cleanup);

describe('TargetSection device groups', () => {
  it('a partner-wide flow picks all, groups or filter, never specific devices', () => {
    render(section({ partnerWide: true, target: { kind: 'unset' } }));
    expect(picks()).toEqual(['all', 'groups', 'filter']);
  });

  it('a partner-wide flow lists partner groups and passes no organization', () => {
    render(section({ partnerWide: true }));
    expect(seen.props?.modes).toEqual(['all', 'groups', 'filter']);
    expect(seen.props?.groupOwnerScope).toBe('partner');
    expect(seen.props?.orgId).toBeUndefined();
  });

  it('an organization flow keeps four modes and its organization groups', () => {
    const { unmount } = render(section({ target: { kind: 'unset' } }));
    expect(picks()).toEqual(['all', 'manual', 'groups', 'filter']);
    unmount();
    render(section());
    expect(seen.props?.modes).toEqual(['all', 'manual', 'groups', 'filter']);
    expect(seen.props?.groupOwnerScope).toBe('organization');
    expect(seen.props?.orgId).toBe(ORG);
  });

  it('a stored partner-wide target naming an unavailable group says so', async () => {
    render(section({ partnerWide: true, target: groupsTarget([LISTED, GONE]) }));
    expect(await screen.findByTestId('flow-form-target-group-unavailable')).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId(`group-unavailable-${GONE}`)).toBeInTheDocument();
  });

  it('shows no alert when every stored group is listed', async () => {
    render(section({ partnerWide: true, target: groupsTarget([LISTED]) }));
    await screen.findByTestId(`group-checkbox-${LISTED}`);
    await waitFor(() => expect(screen.queryByTestId('flow-form-target-group-unavailable')).toBeNull());
  });
});
