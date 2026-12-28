import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { pushUrl, replaceUrl } from '../../lib/replaceUrl';
import { useHashState } from '../../lib/useHashState';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { DeviceAction } from '../devices/list/deviceActions';
import { showToast } from '../shared/Toast';

const DETAILS_KEY = 'details';

const addressWith = (id: string | null): string =>
  `${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, { [DETAILS_KEY]: id ? [id] : null }, [])}`;

export interface DeviceDetails {
  /** The device named in the address; null when no details are open. */
  openId: string | null;
  /** Its row, when the list has shown it. */
  row: DeviceRow | null;
  /** The list has answered, and the device is not on the page of it that the address opens. */
  notListed: boolean;
  /** The row action that opens the details. */
  action: DeviceAction;
  onRowsLoaded(rows: DeviceRow[]): void;
  close(): void;
}

/**
 * The details drawer of a security page's device list, kept in the address
 * (`details=<device id>` beside the list's own keys): a copied link and a
 * reload open the same list with the same device, and Back closes it.
 */
export function useDeviceDetails(label: string): DeviceDetails {
  const { t } = useTranslation('security');
  const [openId, setOpenId] = useHashState<string | null>(null, (hash) => parseHashGrammar(hash, []).params[DETAILS_KEY]?.[0]);
  // Every row the list has shown: the drawer keeps its device when the list goes on to other rows.
  const seen = useRef(new Map<string, DeviceRow>());
  const [answers, setAnswers] = useState(0);
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seen.current.set(row.rowId, row);
    setAnswers((n) => n + 1);
  }, []);
  const close = useCallback(() => {
    setOpenId(null);
    replaceUrl(addressWith(null));
  }, [setOpenId]);
  const action = useMemo<DeviceAction>(() => ({
    id: 'security-details',
    label,
    appliesTo: () => true,
    visibleFor: (row) => row.class === 'agent',
    surfaces: ['row'],
    primary: true,
    run: async (targets) => {
      if (targets.mode !== 'ids') return;
      const row = seen.current.get(targets.ids[0] ?? '');
      if (row) {
        setOpenId(row.id);
        pushUrl(addressWith(row.id));
        return;
      }
      // Every row the list offers the action on was read by this page.
      console.error('[security] details could not resolve its row', { ticked: targets.ids.length });
      showToast({ type: 'error', message: t('common:list.actionFailed') });
    },
  }), [label, setOpenId, t]);
  const row = openId ? [...seen.current.values()].find((r) => r.id === openId) ?? null : null;
  return { openId, row, notListed: openId !== null && row === null && answers > 0, action, onRowsLoaded, close };
}
