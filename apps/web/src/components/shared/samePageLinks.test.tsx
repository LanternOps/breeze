import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectSamePageClick } from '@/__tests__/expectSamePageClick';
import { installAstroClientRouterStandIn } from '@/__tests__/astroClientRouterStandIn';
import AiPlanReviewCard from '@/components/ai/AiPlanReviewCard';
import { LegacyFreezeNotice } from '@/components/configurationPolicies/featureTabs/LegacyFreezeNotice';
import DomainGroupView from '@/components/devices/time/DomainGroupView';
import type { FleetTimeDomainSummary } from '@/components/devices/time/fleetTypes';
import Breadcrumbs from '@/components/layout/Breadcrumbs';
import KeyboardShortcutsHelp from '@/components/layout/KeyboardShortcutsHelp';
import { useUiStore } from '@/stores/uiStore';
import { ActionMenu } from './ActionMenu';
import RecordJumpOffs, { type JumpOff } from './RecordJumpOffs';
import { NotFoundState } from './states';
import { RecordHeader } from './record/RecordHeader';

// Links that lead to a hash of the page they stand on. Astro's router moves the
// address of a plain link without a `hashchange`, so the page does not react.
describe('links to a hash of the same page reach the page', () => {
  let before = '/';
  beforeEach(() => {
    before = window.location.href;
  });
  afterEach(() => window.history.replaceState(null, '', before));

  const devices: JumpOff = {
    id: 'devices', label: 'Devices', href: '/settings/sites/s1#devices', count: 79,
    subCounts: [{ id: 'network', label: 'network', count: 48, href: '/settings/sites/s1#devices&class=network' }],
  };

  it('the tile and the sub counts of a record overview', async () => {
    render(<RecordJumpOffs entries={[devices]} couldNotLoadLabel="Could not load" />);
    await expectSamePageClick(screen.getByTestId('record-jump-off-devices'));
    await expectSamePageClick(screen.getByTestId('record-jump-off-devices-network'));
  });

  it('the way back from a record that is not there', async () => {
    render(<NotFoundState object="ring" homeHref="/patches#rings" />);
    await expectSamePageClick(screen.getByTestId('not-found-state-home'));
  });

  it('a tile whose own handler takes over keeps its say', () => {
    window.history.replaceState({}, '', '/settings/sites/s1#overview');
    const onClick = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(<RecordJumpOffs entries={[{ ...devices, onClick }]} couldNotLoadLabel="Could not load" />);
    fireEvent.click(screen.getByTestId('record-jump-off-devices'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('#overview');
  });

  it('a tile that leads to another page is left to the router', () => {
    window.history.replaceState({}, '', '/organizations/o1#overview');
    const router = installAstroClientRouterStandIn();
    render(<RecordJumpOffs entries={[devices]} couldNotLoadLabel="Could not load" />);
    const tile = screen.getByTestId('record-jump-off-devices');
    fireEvent.click(tile);
    router.uninstall();
    expect(router.intercepted).toEqual([tile]);
  });

  it('the numbers of a time domain', async () => {
    const domain = {
      orgId: 'o1', orgName: 'Org', domainDns: 'ad.example', devices: 4, pdc: null, pdcExpected: false,
      health: { healthy: 1, warning: 0, critical: 3, unknown: 0 },
    } as unknown as FleetTimeDomainSummary;
    render(<DomainGroupView domains={[domain]} devicesHref={(_, health) => `/devices/time#view=devices&health=${health ?? ''}`} />);
    await expectSamePageClick(screen.getByTestId('time-domain-devices'));
    await expectSamePageClick(screen.getByTestId('time-domain-critical'));
  });

  it('a link item of an action menu', async () => {
    render(<ActionMenu label="More" testId="menu" items={[{ id: 'a', label: 'Settings', href: '/devices/network/n1#overview/settings', testId: 'item' }]} />);
    fireEvent.click(screen.getByTestId('menu'));
    await expectSamePageClick(screen.getByTestId('item'));
  });

  it('the primary link of a record header', async () => {
    render(
      <RecordHeader kind="policy" id="p" record={{}} can={() => true} testId="rec"
        spec={{ title: 'Baseline', scope: { orgId: null }, actions: [{ id: 'open', label: 'Open tab', href: '/configuration-policies/p#monitors', tone: 'primary', primary: true, appliesTo: () => true, surfaces: ['record'] } as never] }} />,
    );
    await expectSamePageClick(screen.getByText('Open tab').closest('a')!);
  });

  it('a breadcrumb', async () => {
    render(<Breadcrumbs items={[{ label: 'Tickets', href: '/tickets#type=change' }, { label: 'T-1' }]} />);
    await expectSamePageClick(screen.getByRole('link', { name: 'Tickets' }));
  });

  it('the link of the keyboard help to its own setting, which also closes the help', async () => {
    useUiStore.setState({ isShortcutsHelpOpen: true });
    render(<KeyboardShortcutsHelp />);
    await expectSamePageClick(screen.getByTestId('char-key-state').querySelector('a')!);
    expect(useUiStore.getState().isShortcutsHelpOpen).toBe(false);
  });

  it('a refused plan in the chat dock, on the Approvals page', async () => {
    render(<AiPlanReviewCard steps={[]} onApprove={vi.fn()} onReject={vi.fn()} policyRefusal={{ approvalRequestId: '77777777-7777-4777-8777-777777777777', code: 'step_up_required' }} />);
    await expectSamePageClick(screen.getByTestId('ai-plan-open-approvals'));
  });

  it('the note about frozen monitors on its own policy', async () => {
    render(<LegacyFreezeNotice policyId="p1" />);
    await expectSamePageClick(screen.getByTestId('legacy-freeze-link'));
  });
});
