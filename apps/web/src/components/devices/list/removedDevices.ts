/**
 * "Show removed devices": an on/off item for a page's menu that adds removed
 * (decommissioned) devices to its list. The choice is part of the address, like
 * the list's search and filter, so a link and a reload keep it. A filter that
 * names the removed status asks for them by itself (`toDeviceListQuery`).
 */
import { useTranslation } from 'react-i18next';
import { parseHashGrammar, writeHashKeys } from '../../../lib/hashParams';
import { replaceUrl } from '../../../lib/replaceUrl';
import { useHashState } from '../../../lib/useHashState';
import type { ActionMenuItem } from '../../shared/ActionMenu';
import { DEVICES_DIALOG_TOKENS } from '../devicesDialogHash';

const keyFor = (hashPrefix: string | undefined) => (hashPrefix ? `${hashPrefix}.removed` : 'removed');

/** The hash with the choice written, every other part kept. */
export function withRemovedInHash(hash: string, shown: boolean, hashPrefix?: string): string {
  return writeHashKeys(hash, { [keyFor(hashPrefix)]: shown ? ['1'] : null }, DEVICES_DIALOG_TOKENS);
}

function removedInHash(hash: string, hashPrefix?: string): boolean {
  return parseHashGrammar(hash, DEVICES_DIALOG_TOKENS).params[keyFor(hashPrefix)]?.[0] === '1';
}

/** `enabled: false` (a list whose page offers no such item) is always off. */
export function useShowRemovedDevices(
  { hashPrefix, enabled, testId }: { hashPrefix?: string; enabled: boolean; testId: string },
): { shown: boolean; item: ActionMenuItem } {
  const { t } = useTranslation('devices');
  const read = (hash: string) => enabled && removedInHash(hash, hashPrefix);
  // The first render already reads the address: turning the choice on after it
  // would read the list twice and drop the page a link names.
  const [shown, setShown] = useHashState<boolean>(typeof window === 'undefined' ? false : read(window.location.hash), read);
  return {
    shown,
    item: {
      id: 'show-removed-devices',
      label: t('devicesPage.listOptions.showRemoved'),
      checked: shown,
      onSelect: () => {
        setShown(!shown);
        const next = withRemovedInHash(window.location.hash, !shown, hashPrefix);
        if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
      },
      testId,
    },
  };
}
