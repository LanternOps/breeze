import '@/lib/i18n';

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { GroupExecutionVerdict } from '@breeze/shared';

import { configFeatureLabel } from '../configurationPolicies/configPolicyLabels';
import { GroupExecutionNotice, admissionChangesPolicy } from './GroupExecutionNotice';
import { parseListHash } from '../shared/list/useListHashState';
const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
import { referencedGroupId } from '../devices/deviceGroupMenuData';
import { readAdmissionStateFromHash, reviewListHref } from '../devices/admissions/admissionHash';

const auth = vi.hoisted(() => ({ tokens: null as { accessToken: string } | null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: typeof auth) => unknown) => selector(auth),
}));
const signedInAs = (scope: 'partner' | 'organization' | 'system') => {
  auth.tokens = { accessToken: `x.${btoa(JSON.stringify({ scope }))}.y` };
};

const refused = (execution: Partial<GroupExecutionVerdict['execution']>, policyEffect?: GroupExecutionVerdict['policyEffect']) => ({
  groupId: 'g-1',
  execution: { source: 'refused' as const, causeGroupId: 'g-1', memberCount: 3, ...execution },
  ...(policyEffect ? { policyEffect } : {}),
});

const text = () => screen.getByTestId('group-execution-notice-g-1').textContent;

describe('GroupExecutionNotice', () => {
  it('says execution features will skip a group whose rule uses a reported field, by its label', () => {
    render(<GroupExecutionNotice verdict={refused({ reason: 'refused_fields', fields: ['hostname', 'custom.asset'] })} />);
    expect(text()).toBe(
      'Scripts, automations and software deployments will skip this group: its rule uses Hostname, custom.asset, which the device reports itself.',
    );
  });

  it('says the field comes from a referenced group when another group decided', () => {
    render(<GroupExecutionNotice verdict={refused({ reason: 'refused_fields', fields: ['hostname'], causeGroupId: 'g-2' })} />);
    expect(text()).toContain('a group its rules reference uses Hostname');
  });

  it.each([
    ['cycle', 'Remove one of the references'],
    ['unavailable', 'no longer exists or is not visible here'],
    ['limit', 'Reduce how deeply groups reference each other'],
    ['unexplained_members', 'save a dynamic group with no rules again'],
    ['unreadable_rules', 'save its rules again'],
  ] as const)('gives the reason and the fix for %s', (reason, fix) => {
    render(<GroupExecutionNotice verdict={refused({ reason })} />);
    expect(text()).toContain('will skip this group');
    expect(text()).toContain(fix);
  });

  const hidden = (policyEffect?: GroupExecutionVerdict['policyEffect']) =>
    refused({ reason: 'unavailable', fields: [], causeGroupId: undefined }, policyEffect);

  it('stays neutral when the answer names no deciding group', () => {
    render(<GroupExecutionNotice verdict={hidden()} />);
    expect(text()).toBe(
      'Scripts, automations and software deployments will skip this group. This group cannot be resolved: it, or a group its rules reference, is not available to you here. Review the groups its rules reference.',
    );
  });

  it('stays neutral on a policy when the answer names no deciding group', () => {
    render(<GroupExecutionNotice context="policy" verdict={hidden({ skips: ['software_policy'], applies: [] })} />);
    expect(text()).toContain('This group cannot be resolved: it, or a group its rules reference, is not available to you here. Review the groups its rules reference.');
    expect(text()).toMatch(/Software[^.]* will skip this group\./);
    expect(text()).not.toContain('undefined');
  });

  it('renders nothing for a group whose members run', () => {
    const { container } = render(
      <GroupExecutionNotice verdict={{ groupId: 'g-1', execution: { source: 'members', memberCount: 3 } }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing without a verdict', () => {
    const { container } = render(<GroupExecutionNotice verdict={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('names the policy features that skip the group and the ones that still apply', () => {
    render(
      <GroupExecutionNotice
        context="policy"
        verdict={refused(
          { reason: 'refused_fields', fields: ['hostname'] },
          { skips: ['software_policy', 'maintenance'], applies: ['patch', 'monitoring'] },
        )}
      />,
    );
    expect(text()).toContain('uses Hostname');
    expect(text()).toMatch(/Software.*[Mm]aintenance.* will skip this group\./);
    expect(text()).toMatch(/[Pp]atch.*[Mm]onitoring.* still apply\./);
    expect(text()).not.toContain('Scripts, automations');
  });

  it('says a restrict-only feature only makes a device stricter instead of listing it as skipping', () => {
    render(
      <GroupExecutionNotice
        context="policy"
        verdict={refused(
          { reason: 'refused_fields', fields: ['hostname'] },
          { skips: ['remote_access', 'helper', 'software_policy'], applies: [] },
        )}
      />,
    );
    expect(text()).toMatch(/Remote Access can only make a device stricter/);
    expect(text()).toContain('the Helper applies only its permission level');
    expect(text()).toMatch(/Software[^.]* will skip this group\./);
    expect(text()).not.toMatch(/Remote Access[^.]* will skip/);
  });

  it('renders nothing for a policy none of whose features skip the group, or with no effect', () => {
    const none = render(
      <GroupExecutionNotice context="policy" verdict={refused({ reason: 'cycle' }, { skips: [], applies: ['patch'] })} />,
    );
    expect(none.container).toBeEmptyDOMElement();
    const missing = render(<GroupExecutionNotice context="policy" verdict={refused({ reason: 'cycle' })} />);
    expect(missing.container).toBeEmptyDOMElement();
  });
  describe('reviewed group (admissions)', () => {
    const admissions = (admitted: number, proposed: number) => ({
      groupId: 'g-1',
      execution: { source: 'admissions' as const, memberCount: admitted, admitted, proposed, removalProposed: 0 },
    });

    it('says how many admitted devices it runs on and links the proposals to the review list', () => {
      render(<GroupExecutionNotice verdict={admissions(120, 13)} />);
      expect(text()).toBe('Runs on 120 admitted devices. 13 proposals are not admitted. Review.');
      const hash = screen.getByTestId('group-execution-review-link').getAttribute('href')!.slice('/devices'.length);
      expect(referencedGroupId(decodeFilterFromHash(hash))).toBe('g-1');
      expect(readAdmissionStateFromHash(hash)).toBe('proposed');
    });

    it('uses singular forms', () => {
      render(<GroupExecutionNotice verdict={admissions(1, 1)} />);
      expect(text()).toBe('Runs on 1 admitted device. 1 proposal is not admitted. Review.');
    });

    it('leaves out the proposals sentence and the link when there are none', () => {
      render(<GroupExecutionNotice verdict={admissions(5, 0)} />);
      expect(text()).toBe('Runs on 5 admitted devices.');
      expect(screen.queryByTestId('group-execution-review-link')).toBeNull();
    });

    it('says it runs on nothing until members are admitted', () => {
      render(<GroupExecutionNotice verdict={admissions(0, 4)} />);
      expect(text()).toBe('Runs on 0 devices until members are admitted. Review.');
      expect(screen.getByTestId('group-execution-review-link')).toBeTruthy();
    });

    it('words the policy context for scripts and automations', () => {
      render(<GroupExecutionNotice context="policy" verdict={{ ...admissions(120, 13), policyEffect: { skips: [], applies: ['software_policy'] } }} />);
      expect(text()).toBe('Scripts and automations from this policy run on 120 admitted devices. 13 proposals are not admitted. Review.');
    });

    const withFeatures = (admitted: number, proposed: number, applies: string[]) => ({
      ...admissions(admitted, proposed),
      policyEffect: { skips: [], applies },
    });

    it('does not say a Peripheral Control only policy runs scripts', () => {
      render(<GroupExecutionNotice context="policy" verdict={withFeatures(1, 0, ['peripheral_control'])} />);
      expect(text()).toBe('Peripheral Control from this policy applies in full once a device is admitted. Until then it applies only to the device classes where it is stricter.');
    });

    it('says scripts run on admitted devices when the policy has an execution-gated feature only', () => {
      render(<GroupExecutionNotice context="policy" verdict={withFeatures(1, 0, ['software_policy'])} />);
      expect(text()).toBe('Scripts and automations from this policy run on 1 admitted device.');
    });

    it('says both when the policy mixes the two, then the proposals', () => {
      render(<GroupExecutionNotice context="policy" verdict={withFeatures(3, 2, ['software_policy', 'peripheral_control'])} />);
      expect(text()).toBe('Scripts and automations from this policy run on 3 admitted devices. Peripheral Control from this policy applies in full once a device is admitted. Until then it applies only to the device classes where it is stricter. 2 proposals are not admitted. Review.');
    });

    const STRICTER = 'Through this group, Remote Access can only make a device stricter: each setting applies only where it is stricter than what the device otherwise gets.';
    const HELPER = 'Through this group, the Helper applies only its permission level, and only where it is lower than what the device otherwise gets.';

    it.each([
      ['remote_access', STRICTER],
      ['containment', STRICTER.replace('Remote Access', configFeatureLabel('containment'))],
      ['helper', HELPER],
    ])('says of a policy with %s only that it restricts, and not that something runs', (type, sentence) => {
      render(<GroupExecutionNotice context="policy" verdict={withFeatures(3, 2, [type])} />);
      expect(text()).toBe(`${sentence} 2 proposals are not admitted. Review.`);
    });

    it('says what runs and what only restricts when the policy has both', () => {
      render(<GroupExecutionNotice context="policy" verdict={withFeatures(3, 0, ['automation', 'remote_access', 'helper'])} />);
      expect(text()).toBe(`Scripts and automations from this policy run on 3 admitted devices. ${STRICTER} ${HELPER}`);
    });

    it('leaves the number out when the assignment narrows the group by a filter', () => {
      const view = render(<GroupExecutionNotice filtered verdict={admissions(5, 0)} />);
      expect(text()).toBe("Runs on the admitted devices that match the assignment's filters.");
      view.unmount();
      render(<GroupExecutionNotice filtered verdict={admissions(0, 4)} />);
      expect(text()).toBe('Runs on 0 devices until members are admitted. Review.');
    });

    it('shows nothing for a policy of purely protective features', () => {
      const { container } = render(<GroupExecutionNotice context="policy" verdict={withFeatures(3, 2, ['security', 'warranty'])} />);
      expect(container).toBeEmptyDOMElement();
    });

    it('words the policy context with no admitted devices', () => {
      render(<GroupExecutionNotice context="policy" verdict={{ ...admissions(0, 0), policyEffect: { skips: [], applies: ['software_policy'] } }} />);
      expect(text()).toBe('Scripts and automations from this policy run on 0 devices until members are admitted.');
    });

    it.each(['partner', 'system'] as const)('links a partner-wide group to its review list for a %s session', (scope) => {
      signedInAs(scope);
      render(<GroupExecutionNotice partnerWide verdict={admissions(0, 13)} />);
      expect(text()).toBe('Runs on 0 devices until members are admitted. Review.');
      expect(screen.getByTestId('group-execution-review-link').getAttribute('href')).toBe(reviewListHref('g-1', 'proposed'));
    });

    it('has no link on a partner-wide group for a person of one organization, who cannot open its review list', () => {
      signedInAs('organization');
      render(<GroupExecutionNotice partnerWide verdict={admissions(120, 13)} />);
      expect(text()).toBe('Runs on 120 admitted devices. 13 proposals are not admitted.');
      expect(screen.queryByTestId('group-execution-review-link')).toBeNull();
    });

    it('has no link on a partner-wide group until it is known who is signed in', () => {
      auth.tokens = null;
      render(<GroupExecutionNotice partnerWide verdict={admissions(0, 4)} />);
      expect(text()).toBe('Runs on 0 devices until members are admitted.');
      expect(screen.queryByTestId('group-execution-review-link')).toBeNull();
    });

    it('links an organization group for a person of that organization', () => {
      signedInAs('organization');
      render(<GroupExecutionNotice verdict={admissions(0, 4)} />);
      expect(screen.getByTestId('group-execution-review-link')).toBeTruthy();
    });
  });

  it('renders nothing for a group whose members run', () => {
    const { container } = render(
      <GroupExecutionNotice verdict={{ groupId: 'g-1', execution: { source: 'members', memberCount: 3 } }} />,
    );
    expect(container.firstChild).toBeNull();
  });
});

describe('admissionChangesPolicy', () => {
  const reviewed = (applies?: string[]): GroupExecutionVerdict => ({
    groupId: 'g-1',
    execution: { source: 'admissions', memberCount: 3, admitted: 2, proposed: 1, removalProposed: 0 },
    ...(applies ? { policyEffect: { skips: [], applies } } : {}),
  });

  it('admissionChangesPolicy is false for a protective-only policy and true when a feature runs on the device', () => {
    expect(admissionChangesPolicy(reviewed(['security', 'warranty']))).toBe(false);
    expect(admissionChangesPolicy(reviewed())).toBe(false);
    expect(admissionChangesPolicy({ groupId: 'g-1', execution: { source: 'members', memberCount: 3 }, policyEffect: { skips: [], applies: ['software_policy'] } })).toBe(false);
    expect(admissionChangesPolicy(reviewed(['software_policy']))).toBe(true);
    expect(admissionChangesPolicy(reviewed(['peripheral_control']))).toBe(true);
  });
});
