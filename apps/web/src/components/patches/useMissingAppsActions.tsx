/**
 * Reinstall, Re-check and Dismiss for rows of the Missing apps list: the
 * device page's actions (`devices/brokenInstallActions.ts`), for one row or the
 * ticked ones, behind one question.
 *
 * The list's rows say how many apps a device is missing, not which records, and
 * may be older than the device. So each device's open records are read when an
 * action is chosen, and the question is about those. A request is sent once per
 * record, one after another; one that got no answer is never sent again from
 * this page, as the server refuses a second one only until the first has finished.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { listBrokenInstalls, type BrokenInstall } from '@/lib/api/brokenInstalls';
import { useOrgStore } from '../../stores/orgStore';
import type { DeviceRow } from '../../lib/deviceList/types';
import {
  BROKEN_INSTALL_PERMISSION,
  brokenInstallDoneMessage,
  brokenInstallName,
  canReinstall,
  isQueuedAction,
  runBrokenInstallAction,
} from '../devices/brokenInstallActions';
import type { DeviceAction } from '../devices/list/deviceActions';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { useListSetChange } from '../shared/list/useListSetChange';
import { brokenInstallProjection } from './missingAppsList';
import { PATCHES_TABS } from './patchesHash';
import { formatNumber } from '@/lib/i18n/format';

type Action = 'reinstall' | 'recheck' | 'dismiss';

/**
 * Records with a reinstall or re-check queued, or perhaps queued, or being
 * sent, by what the record said then. Kept outside the hook: the tab unmounts
 * on every tab switch, and the record stays open until the device reports.
 */
const sent = new Map<string, string>();
const stateOf = (r: BrokenInstall): string => JSON.stringify([r.status, r.openedAt, r.lastVerifiedAt, r.failedVersion, r.restoreResult]);
/** Whether an action was sent for the record and the device has not reported since. */
const awaitsReport = (r: BrokenInstall): boolean => sent.get(r.id) === stateOf(r);
/** For tests. */
export const forgetSentForTests = (): void => sent.clear();

/** Each device is read, and each of its apps is a request of its own. */
const MAX_DEVICES = 100;
const READS_AT_ONCE = 5;

interface Device {
  id: string;
  name: string;
}
/** One app missing on one device. */
interface Item {
  device: Device;
  record: BrokenInstall;
}

interface Question {
  action: Action;
  /** Null while the records are read. */
  found: null | {
    items: Item[];
    unread: Device[];
    closed: number;
    noPrevious: Item[];
    sent: Item[];
  };
  /** The chosen apps, when a device is missing more than one. */
  chosen: ReadonlySet<string>;
}

interface Result {
  action: Action;
  done: Item[];
  unknown: Item[];
  failed: Array<{ reason: string; items: Item[] }>;
}

const appKey = (item: Item): string => `${item.record.provider}:${item.record.packageId}`;
const deviceCount = (items: readonly Item[]): number => new Set(items.map((item) => item.device.id)).size;

/** Whether some device is missing more than one app, so that the user has to say which. */
function needsChoice(items: readonly Item[]): boolean {
  return deviceCount(items) < items.length;
}

/** One entry per app, by name, with the devices missing it. */
function appsOf(items: readonly Item[]): Array<{ key: string; name: string; devices: number }> {
  const apps = new Map<string, Item[]>();
  for (const item of items) apps.set(appKey(item), [...(apps.get(appKey(item)) ?? []), item]);
  return [...apps]
    .map(([key, own]) => ({ key, name: brokenInstallName(own[0]!.record), devices: deviceCount(own) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function readOpenRecords(devices: readonly Device[]): Promise<Array<{ device: Device; records: BrokenInstall[] | null }>> {
  const out: Array<{ device: Device; records: BrokenInstall[] | null }> = new Array(devices.length);
  let next = 0;
  const worker = async () => {
    while (next < devices.length) {
      const index = next++;
      const device = devices[index]!;
      try {
        out[index] = { device, records: (await listBrokenInstalls(device.id)).filter((record) => record.status === 'open') };
      } catch (err) {
        console.error('[patches] the missing apps of a device could not be read', err);
        out[index] = { device, records: null };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, devices.length) }, worker));
  return out;
}

export interface MissingAppsActions {
  pageActions: DeviceAction[];
  onRowsLoaded(rows: DeviceRow[]): void;
  /** Bumped when an action changed something the list shows. */
  refreshKey: number;
  /** The question while one is open. */
  dialog: ReactNode;
  /** What was not done, or may have been, until the user closes it. */
  result: ReactNode;
}

export function useMissingAppsActions(hashPrefix: string): MissingAppsActions {
  const { t } = useTranslation('patches');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [question, setQuestion] = useState<Question | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [result, setResult] = useState<Result | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Only the newest question may be filled in by its reads.
  const asked = useRef(0);

  const close = useCallback(() => {
    if (sendingRef.current) return;
    asked.current += 1;
    setQuestion(null);
  }, []);
  // Devices chosen in another organization's view, or under another filter, are not confirmed in this one.
  useEffect(() => {
    setResult(null);
    return close;
  }, [currentOrgId, close]);
  useListSetChange(close, { hashPrefix, knownTabs: PATCHES_TABS });

  // Every row the list has shown, by row id: a ticked row's page may be gone.
  const seenRows = useRef(new Map<string, DeviceRow>());
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
  }, []);

  const ask = useCallback(async (action: Action, devices: Device[]) => {
    if (sendingRef.current) {
      showToast({ type: 'warning', message: t('missingApps.result.busy') });
      return;
    }
    const request = ++asked.current;
    setQuestion({ action, found: null, chosen: new Set() });
    const read = await readOpenRecords(devices);
    if (request !== asked.current) return;
    const found: NonNullable<Question['found']> = { items: [], unread: [], closed: 0, noPrevious: [], sent: [] };
    for (const { device, records } of read) {
      if (records === null) found.unread.push(device);
      else if (records.length === 0) found.closed += 1;
      else {
        for (const record of records) {
          const item = { device, record };
          if (isQueuedAction(action) && awaitsReport(record)) found.sent.push(item);
          else if (action === 'reinstall' && !canReinstall(record)) found.noPrevious.push(item);
          else found.items.push(item);
        }
      }
    }
    setQuestion({ action, found, chosen: new Set() });
  }, [t]);

  const pageActions = useMemo<DeviceAction[]>(() => {
    const build = (action: Action, label: string): DeviceAction => ({
      id: `broken-install-${action}`,
      label,
      permission: `${BROKEN_INSTALL_PERMISSION.resource}:${BROKEN_INSTALL_PERMISSION.action}`,
      // Every row of this list is an agent device with a missing app; one that no longer has any is said in the question.
      appliesTo: () => true,
      appliesToFacts: () => true,
      visibleFor: (row) => brokenInstallProjection(row) !== null,
      minTargets: 1,
      maxTargets: MAX_DEVICES,
      // Only on rows this page has read: there is no request for "all matching".
      matching: false,
      surfaces: ['row', 'bulk'],
      run: async (targets) => {
        if (targets.mode !== 'ids') return;
        const devices = targets.ids
          .map((id) => seenRows.current.get(id))
          .filter((row): row is DeviceRow => row !== undefined && row.class === 'agent')
          .map((row) => ({ id: row.id, name: row.displayName || row.hostname }));
        if (devices.length > 0) void ask(action, devices);
      },
    });
    return [
      build('reinstall', t('missingApps.actions.reinstall')),
      build('recheck', t('brokenInstall.actions.recheck')),
      build('dismiss', t('brokenInstall.actions.dismiss')),
    ];
  }, [t, ask]);

  const itemText = (item: Item) => `${item.device.name} (${brokenInstallName(item.record)})`;
  const namesOf = (items: readonly Item[]) => items.map(itemText).join(', ');

  const found = question?.found ?? null;
  const choose = found !== null && needsChoice(found.items);
  const apps = found ? appsOf(found.items) : [];
  const chosenItems = found ? (choose ? found.items.filter((item) => question!.chosen.has(appKey(item))) : found.items) : [];

  const doneText = (action: Action, items: readonly Item[]) => {
    const count = deviceCount(items);
    switch (action) {
      case 'reinstall': return t('missingApps.result.reinstall', { count });
      case 'recheck': return t('missingApps.result.recheck', { count });
      case 'dismiss': return t('missingApps.result.dismiss', { count });
    }
  };

  const run = async (action: Action, items: readonly Item[]) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    const next: Result = { action, done: [], unknown: [], failed: [] };
    const failed = (reason: string, item: Item) => {
      const same = next.failed.find((entry) => entry.reason === reason);
      if (same) same.items.push(item);
      else next.failed.push({ reason, items: [item] });
    };
    let signedOut = false;
    // Claimed before the first request, so that a second question asked meanwhile leaves them out.
    if (isQueuedAction(action)) for (const { record } of items) sent.set(record.id, stateOf(record));
    try {
      // A refusal of the session, not of the device: every other request would get it too.
      let refused: string | null = null;
      for (const item of items) {
        if (refused !== null) {
          failed(refused, item);
          continue;
        }
        const outcome = await runBrokenInstallAction(item.device.id, item.record, action, t);
        if (outcome.kind === 'signedOut') {
          signedOut = true;
          break;
        }
        if (outcome.kind === 'failed') {
          failed(outcome.reason, item);
          if (outcome.stop) refused = outcome.reason;
          continue;
        }
        next[outcome.kind].push(item);
      }
    } finally {
      // Only what was queued, or may have been, stays claimed.
      const claimed = new Set([...next.done, ...next.unknown].map((item) => item.record.id));
      for (const { record } of items) if (!claimed.has(record.id)) sent.delete(record.id);
      sendingRef.current = false;
      setSending(false);
      asked.current += 1;
      setQuestion(null);
    }
    if (signedOut) return;
    const clean = next.unknown.length === 0 && next.failed.length === 0;
    // One app on one device: the sentence the device's own page says.
    if (clean) showToast({ type: 'success', message: next.done.length === 1 ? brokenInstallDoneMessage(action, t) : doneText(action, next.done) });
    else if (!mounted.current) {
      // The tab was left meanwhile, so there is no panel to say it.
      const count = next.unknown.length + next.failed.reduce((sum, entry) => sum + entry.items.length, 0);
      showToast({ type: 'warning', message: t('missingApps.result.left', { count, tab: t('patchesPage.tabs.missingApps') }) });
    }
    setResult(clean ? null : next);
    setRefreshKey((key) => key + 1);
  };

  const questionText = (): string => {
    if (!question || !found) return t('missingApps.confirm.reading');
    if (found.items.length === 0) return t('missingApps.confirm.nothing');
    if (chosenItems.length === 0) return t('missingApps.confirm.chooseFirst');
    const names = appsOf(chosenItems).map((app) => app.name).join(', ');
    const count = deviceCount(chosenItems);
    switch (question.action) {
      case 'reinstall': return t('missingApps.confirm.reinstall', { apps: names, count });
      case 'recheck': return t('missingApps.confirm.recheck', { apps: names, count });
      case 'dismiss': return t('missingApps.confirm.dismiss', { apps: names, count });
    }
  };
  const label = question ? pageActions.find((action) => action.id === `broken-install-${question.action}`)!.label : '';

  const dialog = question && (
    <ConfirmDialog
      open
      onClose={close}
      onConfirm={() => void run(question.action, chosenItems)}
      title={label}
      message={<span role="status" className="break-words">{questionText()}</span>}
      confirmLabel={label}
      variant="warning"
      isLoading={sending}
      confirmDisabled={chosenItems.length === 0}
      confirmTestId="missing-apps-confirm-button"
      dialogTestId="missing-apps-confirm"
    >
      {found && (
        <div className="max-h-72 space-y-3 overflow-y-auto text-sm">
          {choose && (
            <fieldset className="space-y-1" disabled={sending}>
              <legend className="mb-1 font-medium">{t('missingApps.confirm.choose')}</legend>
              {apps.map((app) => (
                <label key={app.key} className="flex min-h-6 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={question.chosen.has(app.key)}
                    onChange={(event) => {
                      const chosen = new Set(question.chosen);
                      if (event.target.checked) chosen.add(app.key);
                      else chosen.delete(app.key);
                      setQuestion({ ...question, chosen });
                    }}
                    data-testid={`missing-apps-choice-${app.key}`}
                  />
                  <span className="min-w-0 break-words">{app.name}</span>
                  <span className="text-muted-foreground">{t('patchList.outstandingDevices.badge', { count: app.devices, formatted: formatNumber(app.devices) })}</span>
                </label>
              ))}
            </fieldset>
          )}
          {chosenItems.length > 0 && question.action === 'reinstall' && <p>{t('missingApps.confirm.reinstallNote')}</p>}
          {chosenItems.length > 0 && question.action === 'dismiss' && <p>{t('brokenInstall.dismissConfirm.message')}</p>}
          <div className="space-y-1 break-words text-muted-foreground" data-testid="missing-apps-left-out">
            {found.noPrevious.length > 0 && <p>{t('missingApps.leftOut.noPrevious', { names: namesOf(found.noPrevious) })}</p>}
            {found.sent.length > 0 && <p>{t('missingApps.leftOut.sent', { names: namesOf(found.sent) })}</p>}
            {found.unread.length > 0 && (
              <p>{t('missingApps.leftOut.unread', { count: found.unread.length, names: found.unread.map((device) => device.name).join(', ') })}</p>
            )}
            {found.closed > 0 && <p>{t('missingApps.leftOut.closed', { count: found.closed })}</p>}
          </div>
        </div>
      )}
    </ConfirmDialog>
  );

  const resultPanel = result && (
    <div role="status" data-testid="missing-apps-result" className="flex items-start gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm">
      <div className="max-h-60 min-w-0 flex-1 space-y-2 overflow-y-auto break-words">
        {result.done.length > 0 && <p className="font-medium">{doneText(result.action, result.done)}</p>}
        {result.failed.map(({ reason, items }) => (
          <div key={reason}>
            <p className="font-medium text-destructive">{t('missingApps.result.failed', { names: namesOf(items) })}</p>
            <p>{reason}</p>
          </div>
        ))}
        {result.unknown.length > 0 && (
          <div data-testid="missing-apps-result-unknown">
            <p className="font-medium text-warning-ink">{t('missingApps.result.unknown')}</p>
            <p>{namesOf(result.unknown)}</p>
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={() => setResult(null)}
        aria-label={t('patchComplianceView.install.dismiss')}
        data-testid="missing-apps-result-dismiss"
        className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );

  return { pageActions, onRowsLoaded, refreshKey, dialog, result: resultPanel };
}
