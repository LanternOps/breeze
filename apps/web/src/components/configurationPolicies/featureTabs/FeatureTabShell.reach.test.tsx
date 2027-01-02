import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import FeatureTabShell, { FeatureExecutionContext, type FeatureExecution } from './FeatureTabShell';
import { FeaturePolicyContext, type FeaturePolicyInfo } from './featurePolicyContext';
import { FeatureReadOnlyContext } from './featureEditing';
import { i18n } from '../../../lib/i18n';
import type { ConfigPolicyReach } from '../appliesTo/appliesToApi';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));

// What a save, a Remove and a Reset to parent change on devices (plan W03c
// F3; spec "Save model": "Save · reaches 212 devices").
const reach = (direct: number, throughChildren = 0, partial = false): ConfigPolicyReach => ({
  direct,
  throughChildren,
  organizations: 1,
  ...(partial ? { partial: true as const } : {}),
});

const info = (over: Partial<FeaturePolicyInfo['reach'] & object> = {}, parent: FeaturePolicyInfo['parent'] = null): FeaturePolicyInfo => ({
  reach: { status: 'active', reach: reach(200, 12), childPolicyCount: 0, ...over },
  parent,
});

const shell = (value: FeaturePolicyInfo | null, props: Partial<React.ComponentProps<typeof FeatureTabShell>> = {}) =>
  render(
    <FeaturePolicyContext.Provider value={value}>
      <FeatureTabShell title="Patches" description="d" icon={<span />} isConfigured saving={false} onSave={vi.fn()} {...props}>
        <input data-testid="field" />
      </FeatureTabShell>
    </FeaturePolicyContext.Provider>,
  );

const saveButton = () => screen.getByRole('button', { name: /^save/i });

describe('FeatureTabShell reach (#12470)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('the save reach line shows direct plus through-children on an active policy', () => {
    shell(info());
    expect(saveButton()).toHaveTextContent('Save · reaches 212 devices');
  });

  it("an unapplied parent's saves carry its through-children reach", () => {
    shell(info({ status: 'inactive', reach: reach(0, 148), childPolicyCount: 3 }));
    expect(saveButton()).toHaveTextContent('Save · in use through 3 policies · 148 devices');
  });

  it('a partial reach reads "at least"', () => {
    shell(info({ reach: reach(200, 12, true) }));
    expect(saveButton()).toHaveTextContent('Save · reaches at least 212 devices');
  });

  it('reads plain Save when the reach is unknown, the page gives none, or the save reaches nothing', () => {
    const view = shell(null);
    expect(saveButton()).toHaveTextContent(/^Save$/);
    view.unmount();
    const unknown = shell(info({ reach: null }));
    expect(saveButton()).toHaveTextContent(/^Save$/);
    unknown.unmount();
    shell(info({ status: 'inactive', reach: reach(40), childPolicyCount: 0 }));
    expect(saveButton()).toHaveTextContent(/^Save$/);
  });

  it('Remove says what changes on devices', () => {
    shell(info(), { onRemove: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Not set');
    expect(dialog).toHaveTextContent('This policy reaches 212 devices');
  });

  it("Reset to parent on a parent says its children's devices get the parent's settings", () => {
    shell(info({ status: 'inactive', reach: reach(0, 148), childPolicyCount: 3 }), { onRevert: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /reset to parent/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('3 policies, 148 devices');
    expect(dialog).toHaveTextContent("parent policy's Patches settings");
  });

  it('Remove on an inactive policy nothing is based on says no device changes now', () => {
    shell(info({ status: 'inactive', reach: reach(40), childPolicyCount: 0 }), { onRemove: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    expect(screen.getByRole('dialog')).toHaveTextContent('No device changes now');
  });

  it('an unknown reach adds no device claim to the confirm', () => {
    shell(info({ reach: null }), { onRemove: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).not.toHaveTextContent('reaches');
    expect(dialog).not.toHaveTextContent('No device changes now');
  });

  it('an inherited feature names its parent, with Open when the caller may open it', () => {
    const view = shell(info({}, { name: 'Standard Workstation', href: '/configuration-policies/p-1' }), { isInherited: true });
    const line = screen.getByTestId('feature-tab-from-parent');
    expect(line).toHaveTextContent('From Standard Workstation');
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute('href', '/configuration-policies/p-1');
    view.unmount();
    shell(info({}, { name: 'MSP Baseline', href: null }), { isInherited: true });
    expect(screen.getByTestId('feature-tab-from-parent')).toHaveTextContent('From MSP Baseline');
    expect(screen.queryByRole('link', { name: 'Open' })).toBeNull();
  });

  it('a feature set here names no parent', () => {
    shell(info({}, { name: 'Standard Workstation', href: '/configuration-policies/p-1' }));
    expect(screen.queryByTestId('feature-tab-from-parent')).toBeNull();
  });

  it('a read-only viewer still sees where an inherited feature comes from', () => {
    render(
      <FeatureReadOnlyContext.Provider value>
        <FeaturePolicyContext.Provider value={info({}, { name: 'Standard Workstation', href: null })}>
          <FeatureTabShell title="Patches" description="d" icon={<span />} isConfigured isInherited saving={false} onSave={vi.fn()} onUnlock={vi.fn()}>
            <input />
          </FeatureTabShell>
        </FeaturePolicyContext.Provider>
      </FeatureReadOnlyContext.Provider>,
    );
    expect(screen.getByTestId('feature-tab-from-parent')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('a feature that runs something, on a policy with a reviewed group', () => {
  const GROUP = '11111111-1111-4111-8111-111111111111';
  const mockFetch = vi.mocked(fetchWithAuth);
  const verdict = (execution: Record<string, unknown>) =>
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ data: [{ groupId: GROUP, execution }] })));
  const execution = (over: Partial<FeatureExecution> = {}, reached: Partial<NonNullable<FeatureExecution['execution']>> = {}): FeatureExecution => ({
    featureType: 'automation',
    featureTypesOn: ['automation'],
    execution: { direct: 4, throughChildren: 2, groups: [{ id: GROUP, name: 'Kiosks' }], ...reached },
    ...over,
  });
  const open = (value: FeatureExecution, policy = info(), props: Partial<React.ComponentProps<typeof FeatureTabShell>> = {}) =>
    render(
      <FeaturePolicyContext.Provider value={policy}>
        <FeatureExecutionContext.Provider value={value}>
          <FeatureTabShell title="Automations" description="d" icon={<span />} isConfigured saving={false} onSave={vi.fn()} {...props}>
            <input />
          </FeatureTabShell>
        </FeatureExecutionContext.Provider>
      </FeaturePolicyContext.Provider>,
    );
  const notice = () => screen.findByTestId(`group-execution-notice-${GROUP}`);

  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    verdict({ source: 'admissions', memberCount: 9, admitted: 4, proposed: 5, removalProposed: 0 });
  });

  it('Save counts the admitted devices, and the notice says it of the group and is part of the button\'s description', async () => {
    open(execution());
    expect(saveButton()).toHaveTextContent('Save · reaches 6 devices');
    expect(await notice()).toHaveTextContent('Kiosks: Runs on 4 admitted devices.');
    expect(screen.getByTestId('group-execution-review-link')).toBeInTheDocument();
    expect(saveButton()).toHaveAccessibleDescription(/Kiosks:\s*Runs on 4 admitted devices/);
  });

  it('names no number in the notice when a filter narrows the group, so it never says more than Save', async () => {
    open(execution({}, { direct: 1, throughChildren: 0, groups: [{ id: GROUP, name: 'Kiosks', filtered: true }] }));
    expect(saveButton()).toHaveTextContent('Save · reaches 1 device');
    expect(await notice()).toHaveTextContent("Kiosks: Runs on the admitted devices that match the assignment's filters.");
    expect(await notice()).not.toHaveTextContent('4');
  });

  it('says 0 devices, not that none can be seen, when no device is admitted', async () => {
    verdict({ source: 'admissions', memberCount: 9, admitted: 0, proposed: 9, removalProposed: 0 });
    open(execution({}, { direct: 0, throughChildren: 0 }));
    expect(saveButton()).toHaveTextContent('Save · reaches 0 devices');
    expect(await notice()).toHaveTextContent('Runs on 0 devices until members are admitted.');
  });

  it('counts only the children of a parent that is not in force itself', () => {
    open(execution(), info({ status: 'inactive', reach: reach(200, 12), childPolicyCount: 3 }));
    expect(saveButton()).toHaveTextContent('Save · in use through 3 policies · 2 devices');
  });

  it('with a feature for all members on too, Save keeps its number and the notice says the rest', async () => {
    open(execution({ featureTypesOn: ['automation', 'patch'] }));
    expect(saveButton()).toHaveTextContent('Save · reaches 212 devices');
    expect(await notice()).toHaveTextContent('Runs on 4 admitted devices.');
  });

  it.each([['remote_access'], ['containment'], ['helper']] as const)('with %s on, which still restricts the other members, Save keeps its number', async (type) => {
    open(execution({ featureTypesOn: ['automation', type] }));
    expect(saveButton()).toHaveTextContent('Save · reaches 212 devices');
    expect(await notice()).toHaveTextContent('Runs on 4 admitted devices.');
  });

  it('the tab of such a feature does not say that it runs on the admitted devices only', async () => {
    open(execution({ featureType: 'remote_access', featureTypesOn: ['remote_access'] }));
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(saveButton()).toHaveTextContent('Save · reaches 212 devices');
    expect(saveButton()).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByTestId(`group-execution-notice-${GROUP}`)).toBeNull();
  });

  it('a refused group is worded for the open feature', async () => {
    verdict({ source: 'refused', reason: 'cycle', memberCount: 9, causeGroupId: GROUP });
    const view = open(execution({}, { direct: 0, throughChildren: 0 }));
    expect(await notice()).toHaveTextContent(/Kiosks: .*Automations will skip this group\./);
    view.unmount();
    open(execution({ featureType: 'remote_access', featureTypesOn: ['remote_access'] }));
    expect(await notice()).toHaveTextContent('Remote Access can only make a device stricter');
    expect(await notice()).not.toHaveTextContent('skip this group');
  });

  it('a feature for all members counts all of them and has no notice', async () => {
    open(execution({ featureType: 'patch', featureTypesOn: ['patch'] }));
    expect(saveButton()).toHaveTextContent('Save · reaches 212 devices');
    expect(saveButton()).not.toHaveAttribute('aria-describedby');
    await Promise.resolve();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('without a reviewed or refused group nothing changes', () => {
    open(execution({ execution: undefined }));
    expect(saveButton()).toHaveTextContent('Save · reaches 212 devices');
    expect(saveButton()).not.toHaveAttribute('aria-describedby');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps the admitted count when the group\'s answer fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockFetch.mockImplementation(async () => new Response('{}', { status: 500 }));
    open(execution());
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(saveButton()).toHaveTextContent('Save · reaches 6 devices');
    expect(screen.queryByTestId(`group-execution-notice-${GROUP}`)).toBeNull();
  });

  it('Remove still counts every device that loses the feature\'s settings', () => {
    open(execution(), info(), { onRemove: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /^remove$/i }));
    expect(screen.getByRole('dialog')).toHaveTextContent('This policy reaches 212 devices');
  });
});
