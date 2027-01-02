import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';
import { ThreatActionDialog, type ThreatTarget, type ThreatActionRequest } from './ThreatActionDialog';

const target = (n: number, over: Partial<ThreatTarget> = {}): ThreatTarget => ({
  id: `t${n}`, threatName: `Threat ${n}`, deviceId: `d${n}`, deviceName: `WS-${n}`, orgId: 'org-a', ...over,
});
const show = (request: ThreatActionRequest) => {
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  render(<ThreatActionDialog request={request} onConfirm={onConfirm} onClose={onClose} />);
  return { onConfirm, onClose, dialog: screen.getByTestId('threat-action-dialog') };
};

afterEach(() => act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] })));

describe('ThreatActionDialog', () => {
  it.each([
    ['kill', /stops the running process/i],
    ['s1Quarantine', /SentinelOne moves the file into quarantine/i],
    ['rollback', /earlier copies/i],
    ['quarantine', /moves the file into quarantine/i],
    ['remove', /deletes the file from its disk/i],
    ['restore', /put the file back where it was found/i],
  ] as const)('%s: names the threat and the device and says what happens', (action, effect) => {
    const { dialog, onConfirm } = show({ action, targets: [target(1, { deviceDisplayName: 'Front desk' })] });
    expect(dialog).toHaveTextContent('on Front desk?');
    expect(dialog).toHaveTextContent('“Threat 1” on Front desk');
    expect(dialog).toHaveTextContent(effect);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('for many: the number, the first names, how many more, and on how many devices', () => {
    const targets = [1, 2, 3, 4, 5, 6, 7].map((n) => target(n, n > 5 ? { deviceId: 'd1' } : {}));
    const { dialog } = show({ action: 'remove', targets });
    expect(dialog).toHaveTextContent('Remove 7 threats?');
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '“Threat 1” on WS-1', '“Threat 2” on WS-2', '“Threat 3” on WS-3', '“Threat 4” on WS-4', '“Threat 5” on WS-5', 'and 2 more',
    ]);
    expect(dialog).toHaveTextContent('On 5 devices.');
  });

  it.each([
    ['kill', 'Kill 3 threats?', /stops the running processes of these threats/],
    ['rollback', 'Roll back the changes of 3 threats?', /earlier copies of the files that these threats changed/],
    ['restore', 'Restore 3 files?', /each device to put its file back/],
    ['s1Quarantine', 'Quarantine 3 threats?', /SentinelOne moves the files into quarantine/],
  ] as const)('%s for several: the number, and what happens to each', (action, title, effect) => {
    const { dialog } = show({ action, targets: [target(1), target(2), target(3)] });
    expect(dialog).toHaveTextContent(title);
    expect(dialog).toHaveTextContent(effect);
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(3);
  });

  it('a quarantine by two products says what each does, and for how many', () => {
    const { dialog } = show({ action: 'quarantine', targets: [target(1), target(2), target(3)], s1Count: 1 });
    expect(dialog).toHaveTextContent('Quarantine 3 threats?');
    expect(dialog).toHaveTextContent('Breeze: 2 threats. Each device moves its file into quarantine when it receives the request.');
    expect(dialog).toHaveTextContent('SentinelOne: 1 threat. SentinelOne moves the file into quarantine.');
    expect(dialog).toHaveTextContent('programs that need them stop working');
  });

  it('says how many of the selected ones it is for, only when some are left out', () => {
    const { dialog } = show({ action: 'quarantine', targets: [target(1)], selected: 5 });
    expect(dialog).toHaveTextContent('This is for 1 of the 5 selected threats. The others are left out.');
  });

  it('does not speak of left out ones when all selected take the action', () => {
    const { dialog } = show({ action: 'quarantine', targets: [target(1), target(2)], selected: 2 });
    expect(dialog).not.toHaveTextContent('left out');
  });

  it('names the organization of the device when all organizations are in view, and only then', () => {
    const organizations = [{ id: 'org-a', name: 'Acme' }] as never;
    act(() => useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, organizations }));
    const { dialog } = show({ action: 'kill', targets: [target(1)] });
    expect(dialog).not.toHaveTextContent('Acme');
    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true }));
    expect(dialog).toHaveTextContent('“Threat 1” on WS-1, organization Acme');
  });

  it('says when a name is not known', () => {
    const { dialog } = show({ action: 'kill', targets: [target(1, { threatName: null, deviceName: null, deviceId: null })] });
    expect(dialog).toHaveTextContent('“Unknown threat” on Unknown device');
  });
});

describe('the words of the question', () => {
  const file = (locale: string, ns: string) =>
    JSON.parse(readFileSync(join(process.cwd(), 'src/locales', locale, `${ns}.json`), 'utf8'));

  // The button that closes the question says "Annuler" in French: a title
  // "Annuler les modifications…" would make both buttons mean the same.
  it.each(['en', 'pt-BR', 'es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR'])(
    '%s: no action uses the verb of the button that closes the question',
    (locale) => {
      const stem = String(file(locale, 'common').actions.cancel).toLocaleLowerCase(locale).slice(0, 5);
      expect(stem.length).toBeGreaterThanOrEqual(5);
      const texts = JSON.stringify([file(locale, 'security').threatActionDialog, file(locale, 'threatActions').question]).toLocaleLowerCase(locale);
      expect(texts).not.toContain(stem);
    },
  );
});
