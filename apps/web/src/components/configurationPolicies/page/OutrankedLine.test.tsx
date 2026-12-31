import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { groupReference } from '../../devices/deviceGroupMenuData';
import { devicesListHref } from '../../devices/list/devicesHref';
import OutrankedLine from './OutrankedLine';
import type { PolicyPrecedence } from './precedenceApi';

const devicesOf = (groupId: string) => devicesListHref({ orgId: 'org-b', cls: 'agent', filter: groupReference(groupId) });

const counts = (outranked: number, reached = 40): PolicyPrecedence => ({
  capped: false,
  features: { patch: { reached, outranked } },
});

describe('OutrankedLine (#12472)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('the feature shows Outranked on N devices', () => {
    render(<OutrankedLine policyOrgId="org-b" featureType="patch" state="set_here" precedence={counts(3)} />);
    const line = screen.getByTestId('config-policy-outranked');
    expect(line).toHaveTextContent('Outranked on 3 devices');
    // The count is about the devices the viewer can see.
    expect(line).toHaveTextContent('devices you can see');
    expect(line).not.toHaveTextContent('Too many devices');
  });

  it('one device reads in the singular', () => {
    render(<OutrankedLine policyOrgId="org-b" featureType="patch" state="from_parent" precedence={counts(1)} />);
    expect(screen.getByTestId('config-policy-outranked')).toHaveTextContent('Outranked on 1 device');
  });

  it('capped says to open a device', () => {
    render(<OutrankedLine policyOrgId="org-b" featureType="patch" state="set_here" precedence={{ capped: true }} />);
    const line = screen.getByTestId('config-policy-outranked');
    expect(line).toHaveAttribute('data-state', 'capped');
    expect(line).toHaveTextContent('Too many devices to count');
    expect(line).toHaveTextContent("Open a device's Applied policies tab");
    // Never a number: capped is not zero.
    expect(line.textContent).not.toMatch(/\d/);
  });

  it('zero outranked shows nothing', () => {
    const { container } = render(<OutrankedLine policyOrgId="org-b" featureType="patch" state="set_here" precedence={counts(0)} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('an unknown answer (loading or a failed read) shows nothing, never 0 outranked', () => {
    const { container } = render(<OutrankedLine policyOrgId="org-b" featureType="patch" state="set_here" precedence={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a feature the answer does not mention shows nothing', () => {
    const { container } = render(<OutrankedLine policyOrgId="org-b" featureType="backup" state="set_here" precedence={counts(3)} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a feature not in effect here shows nothing, even capped', () => {
    for (const state of ['not_set', 'unavailable'] as const) {
      const { container, unmount } = render(
        <OutrankedLine policyOrgId="org-b" featureType="patch" state={state} precedence={{ capped: true }} />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  describe('a policy that applies as a restriction', () => {
    const restricting = (count: number, outranked = 0): PolicyPrecedence => ({
      capped: false,
      features: {
        remote_access: {
          reached: 10,
          outranked,
          restricting: count,
          restrictingGroups: [{ id: 'g-1', name: 'Kiosks' }],
        },
      },
    });

    it('says on how many devices it only restricts, and through which group', () => {
      render(<OutrankedLine policyOrgId="org-b" featureType="remote_access" state="set_here" precedence={restricting(4)} />);
      const line = screen.getByTestId('config-policy-restricting');
      expect(line).toHaveTextContent('Applies as a restriction on 4 devices');
      expect(line).toHaveTextContent('Kiosks');
      expect(screen.queryByTestId('config-policy-outranked')).toBeNull();
    });

    it('shows both lines when it is outranked on some devices and restricts on others', () => {
      render(<OutrankedLine policyOrgId="org-b" featureType="remote_access" state="set_here" precedence={restricting(1, 2)} />);
      expect(screen.getByTestId('config-policy-restricting')).toHaveTextContent('Applies as a restriction on 1 device');
      expect(screen.getByTestId('config-policy-outranked')).toHaveTextContent('Outranked on 2 devices');
    });

    it('shows nothing about restriction when it restricts nowhere', () => {
      render(<OutrankedLine policyOrgId="org-b" featureType="remote_access" state="set_here" precedence={restricting(0)} />);
      expect(screen.queryByTestId('config-policy-restricting')).toBeNull();
    });
  });

  describe('peripheral control through a group the devices do not run in (#14069)', () => {
    const peripheral = (count: number, awaitingAdmission: number): PolicyPrecedence => ({
      capped: false,
      features: {
        peripheral_control: {
          reached: 10,
          outranked: 0,
          restricting: count,
          restrictingGroups: [{ id: 'g-1', name: 'Front desk' }],
          awaitingAdmission,
        },
      },
    });

    it('says it applies only per device class where it is at least as strict, and how many are waiting for admission', () => {
      render(<OutrankedLine policyOrgId="org-b" featureType="peripheral_control" state="set_here" precedence={peripheral(3, 2)} />);
      const line = screen.getByTestId('config-policy-restricting');
      expect(line).toHaveTextContent('Applies as a restriction on 3 devices');
      expect(line).toHaveTextContent('Front desk');
      expect(line).toHaveTextContent('device classes where it is at least as strict');
      expect(line).not.toHaveTextContent('details the device reports');
      expect(screen.getByTestId('config-policy-restricting-awaiting-admission')).toHaveTextContent('2 of them are not admitted to the group yet');
    });

    it('one device waiting reads in the singular', () => {
      render(<OutrankedLine policyOrgId="org-b" featureType="peripheral_control" state="set_here" precedence={peripheral(1, 1)} />);
      expect(screen.getByTestId('config-policy-restricting-awaiting-admission')).toHaveTextContent('1 of them is not admitted to the group yet');
    });

    it('says nothing about admission when none of them waits (a refused group)', () => {
      render(<OutrankedLine policyOrgId="org-b" featureType="peripheral_control" state="set_here" precedence={peripheral(3, 0)} />);
      expect(screen.getByTestId('config-policy-restricting')).toBeInTheDocument();
      expect(screen.queryByTestId('config-policy-restricting-awaiting-admission')).toBeNull();
    });
  });

  it('each group in the note about a restriction opens its devices', () => {
    render(
      <OutrankedLine
        policyOrgId="org-b"
        featureType="remote_access"
        state="set_here"
        precedence={{
          capped: false,
          features: { remote_access: { reached: 5, outranked: 0, restricting: 2, restrictingGroups: [{ id: 'g-1', name: 'Laptops' }, { id: 'g-2', name: 'Kiosks' }] } },
        }}
      />,
    );
    const note = screen.getByTestId('config-policy-restricting');
    expect(note).toHaveTextContent('through Laptops, Kiosks, which matches');
    expect(screen.getByRole('link', { name: 'Laptops' })).toHaveAttribute('href', devicesOf('g-1'));
    expect(screen.getByRole('link', { name: 'Kiosks' })).toHaveAttribute('href', devicesOf('g-2'));
  });

  it('a group whose name is not known is shown short, as in the drawer, and opens nothing', () => {
    render(
      <OutrankedLine
        policyOrgId="org-b"
        featureType="remote_access"
        state="set_here"
        precedence={{ capped: false, features: { remote_access: { reached: 5, outranked: 0, restricting: 2, restrictingGroups: [{ id: '12345678-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: null }] } } }}
      />,
    );
    const note = screen.getByTestId('config-policy-restricting');
    expect(note).toHaveTextContent('12345678');
    expect(note).not.toHaveTextContent('12345678-aaaa');
    expect(screen.queryByRole('link')).toBeNull();
  });
});
