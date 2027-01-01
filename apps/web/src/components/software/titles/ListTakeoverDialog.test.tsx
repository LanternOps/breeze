import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import type { SoftwareListTakeover } from '@breeze/shared';
import { useOrgStore } from '../../../stores/orgStore';
import { takeover } from './listAnswers.fixture';
import { ListTakeoverDialog, type ListTakeoverDialogProps } from './ListTakeoverDialog';

const ORG = '11111111-1111-4111-8111-111111111111';
const ZOOM = { name: 'Zoom', vendor: null };

function show(facts: Partial<SoftwareListTakeover> = {}, props: Partial<ListTakeoverDialogProps> = {}) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  const view = render(
    <ListTakeoverDialog
      question={{ kind: 'takeover', confirmCode: 'x', facts: takeover(facts) }}
      action="deny"
      titles={[ZOOM]}
      orgId={ORG}
      confirmLabel="Deny"
      isLoading={false}
      onCancel={onCancel}
      onConfirm={onConfirm}
      {...props}
    />,
  );
  return { onCancel, onConfirm, ...view };
}

const body = () => screen.getByTestId('software-list-question');
const items = (testId: string) => within(screen.getByTestId(testId)).getAllByRole('listitem').map((li) => li.textContent);

describe('ListTakeoverDialog', () => {
  beforeEach(() => {
    useOrgStore.setState({ currentOrgId: ORG, organizations: [{ id: ORG, name: 'First Org' }] as never });
  });

  it('names each policy with its devices', () => {
    show();
    expect(items('software-list-question-displaced')[0]).toMatch(/partner-wide "MSP Blocklist"\s*loses 12 devices/);
    expect(body()).toHaveTextContent('"Default Blocklist" comes into force on 13 more devices.');
    expect(body()).toHaveTextContent('4 rules that are already on the list come into force with it.');
    expect(body()).toHaveTextContent('Denying "Zoom"');
    expect(body()).toHaveTextContent('Organization: First Org');
  });

  it('names a default list that loses devices in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      show({ displaced: [{ name: 'Default Allowlist', partnerWide: false, deviceCount: 3 }] });
      expect(items('software-list-question-displaced')[0]).toContain('"Standard-Zulassungsliste"');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('a policy without a visible name reads "another policy"', () => {
    show({ displaced: [{ name: null, partnerWide: true, deviceCount: 1 }] });
    expect(items('software-list-question-displaced')).toEqual([expect.stringMatching(/^another policy\s*loses 1 device$/)]);
  });

  it('lists the rules that would remove software, with their wait, first', () => {
    show();
    expect(items('software-list-question-removing')).toEqual([
      expect.stringMatching(/^Example Toolbar \(Example Inc\)\s*after 24 hours$/),
      expect.stringMatching(/^Old\*\s*without a waiting time$/),
    ]);
    const all = body().textContent ?? '';
    expect(all.indexOf('Example Toolbar')).toBeLessThan(all.indexOf('MSP Blocklist'));
    expect(body()).toHaveTextContent('2 rules of the list uninstall software by themselves');
    expect(screen.queryByTestId('software-list-question-removing-more')).toBeNull();
  });

  it('says "and N more" when the server named only some of the rules', () => {
    const rules = Array.from({ length: 50 }, (_, i) => ({ name: `App ${i}`, vendor: null, waitHours: 1 }));
    show({ removing: { count: 1250, rules } });
    expect(items('software-list-question-removing')).toHaveLength(50);
    expect(items('software-list-question-removing')[0]).toMatch(/after 1 hour$/);
    expect(screen.getByTestId('software-list-question-removing-more')).toHaveTextContent('and 1,200 more');
  });

  it('says "and N more" when the page names only some of the policies and titles', () => {
    const { unmount } = show({ displaced: Array.from({ length: 53 }, (_, i) => ({ name: `Policy ${i}`, partnerWide: false, deviceCount: 2 })) });
    expect(items('software-list-question-displaced')).toHaveLength(50);
    expect(screen.getByTestId('software-list-question-displaced-more')).toHaveTextContent('and 3 more');
    unmount();
    show({}, { question: { kind: 'otherVendors', confirmCode: 'x', titleCount: 51, titles: Array.from({ length: 51 }, (_, i) => ({ name: 'Zoom', vendor: `V${i}` })) } });
    expect(items('software-list-question-vendors')).toHaveLength(50);
    expect(screen.getByTestId('software-list-question-vendors-more')).toHaveTextContent('and 1 more');
  });

  it('with no removing rule and no displaced policy it has no such list, and says what holds for later devices', () => {
    show({ displaced: [], removing: { count: 0, rules: [] }, gainedDeviceCount: 0, storedRuleCount: 0, futureDevices: true });
    expect(screen.queryByTestId('software-list-question-removing')).toBeNull();
    expect(screen.queryByTestId('software-list-question-displaced')).toBeNull();
    expect(body()).not.toHaveTextContent(/more device|already on the list/);
    expect(body()).toHaveTextContent('It will also apply to devices that are added later.');
  });

  it('counts titles as applications and devices as devices', () => {
    show({}, { titles: [ZOOM, { name: 'Slack', vendor: null }] });
    expect(body()).toHaveTextContent('Denying 2 applications');
    expect(body()).toHaveTextContent('13 more devices');
    expect(screen.queryByTestId('software-list-question-left-out')).toBeNull();
  });

  it('counts what the server writes: the chosen titles that it skips are left out', () => {
    const titles = ['Zoom', 'Slack', 'Teams', 'Webex'].map((name) => ({ name, vendor: null }));
    const question = { kind: 'takeover' as const, confirmCode: 'x', facts: takeover(), titleCount: 2 };
    const { unmount } = show({}, { titles, question });
    expect(body()).toHaveTextContent('Denying 2 applications');
    expect(screen.getByTestId('software-list-question-left-out')).toHaveTextContent('2 of the chosen applications are left out');
    unmount();
    // Two spellings of one title are one: nothing is left out.
    show({}, { titles: [ZOOM, { name: 'zoom ', vendor: null }, { name: 'Slack', vendor: null }], question });
    expect(screen.queryByTestId('software-list-question-left-out')).toBeNull();
  });

  it('names the other vendors a denial covers, and says when they are also kept removed', () => {
    const question = { kind: 'otherVendors' as const, confirmCode: 'x', titleCount: 1, titles: [{ name: 'Zoom', vendor: 'Zoom Video' }] };
    const { unmount } = show({}, { question });
    expect(items('software-list-question-vendors')).toEqual(['"Zoom" from Zoom Video']);
    expect(body()).toHaveTextContent('This also denies:');
    unmount();
    show({}, { question, action: 'keep' });
    expect(body()).toHaveTextContent('This also denies and keeps removing:');
  });

  it.each([
    ['the list that the server names', { policyName: 'Default Allowlist' }, 'The rule on "Default Allowlist" has no vendor'],
    ['the Default Blocklist for a server that names none', {}, 'The rule on "Default Blocklist" has no vendor'],
  ])('the vendor question names %s', (_what, named, text) => {
    const question = { kind: 'otherVendors' as const, confirmCode: 'x', titleCount: 1, titles: [{ name: 'Zoom', vendor: 'Zoom Video' }], ...named };
    for (const action of ['deny', 'keep'] as const) {
      const { unmount } = show({}, { question, action });
      expect(body()).toHaveTextContent(text);
      unmount();
    }
  });

  it('"keep removing" says that the chosen titles are uninstalled too, before the rules of the list', () => {
    const { unmount } = show({}, { action: 'keep' });
    const text = body().textContent ?? '';
    expect(text).toContain('"Zoom" is then also uninstalled wherever the list applies.');
    expect(text.indexOf('is then also uninstalled')).toBeLessThan(text.indexOf('Example Toolbar'));
    unmount();
    const many = show({}, { action: 'keep', titles: [ZOOM, { name: 'Slack', vendor: null }] });
    expect(body()).toHaveTextContent('The 2 applications are then also uninstalled wherever the list applies.');
    many.unmount();
    show();
    expect(body()).not.toHaveTextContent('then also uninstalled');
  });

  it('puts no list inside a paragraph', () => {
    show();
    expect(body().querySelector('p ul, p ol, p div')).toBeNull();
  });

  it('Cancel has the focus, sends nothing and closes', () => {
    const { onCancel, onConfirm } = show();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('data-testid', 'software-list-question-cancel');
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('while the request runs neither a press nor Escape does anything', () => {
    const { onCancel, onConfirm } = show({}, { isLoading: true });
    fireEvent.click(screen.getByTestId('software-list-question-confirm'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });
});
