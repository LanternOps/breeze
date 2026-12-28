import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { pushUrl, replaceUrl } from '../../lib/replaceUrl';
import { useHashState } from '../../lib/useHashState';
import { usePageHistory } from '../../lib/usePageHistory';
import type { DeviceRow } from '../../lib/deviceList/types';
import type { DeviceAction } from '../devices/list/deviceActions';
import { showToast } from '../shared/Toast';
import { isRecordId } from './useAddressKeys';

const DETAILS_KEY = 'details';
/** On the history entry that opening the details added: the device they are of. */
const OPENED_MARK = 'securityDetailsOpened';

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
 * reload open the same list with the same device, and Back closes it. Closing it
 * takes back the entry that opening added, so the next Back leaves the page.
 */
export function useDeviceDetails(label: string): DeviceDetails {
  const { t } = useTranslation('security');
  usePageHistory();
  const [openId, setOpenId] = useHashState<string | null>(null, (hash) => {
    const id = parseHashGrammar(hash, []).params[DETAILS_KEY]?.[0];
    return isRecordId(id) ? id : null;
  });
  // Every row the list has shown: the drawer keeps its device when the list goes on to other rows.
  const seen = useRef(new Map<string, DeviceRow>());
  const [answers, setAnswers] = useState(0);
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seen.current.set(row.rowId, row);
    setAnswers((n) => n + 1);
  }, []);
  // The step back comes later than the close: a second close may not step again.
  // `hashchange`, for the page's history hook keeps `popstate` to itself.
  const steppingBack = useRef(false);
  useEffect(() => {
    const arrived = () => { steppingBack.current = false; };
    window.addEventListener('hashchange', arrived);
    return () => window.removeEventListener('hashchange', arrived);
  }, []);
  const close = useCallback(() => {
    setOpenId(null);
    if (steppingBack.current) return;
    const opened = (window.history.state as Record<string, unknown> | null)?.[OPENED_MARK];
    if (opened && opened === parseHashGrammar(window.location.hash, []).params[DETAILS_KEY]?.[0]) {
      steppingBack.current = true;
      window.history.back();
      return;
    }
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
        pushUrl(addressWith(row.id), { [OPENED_MARK]: row.id });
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
