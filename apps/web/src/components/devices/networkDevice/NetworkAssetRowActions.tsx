// The standard actions of a network asset on a row or card of any list of them
// (ui-coherence rule 3): its own web page as the one inline action, then the row
// menu. A list that knows the asset's web pages offers that action only when
// there is one. The menu holds what the asset's record offers and a list can offer too,
// with the record's requests, toasts and question. Deleting an asset stays on
// the record, where its name is typed in first. A change or the web page is only
// offered to a person whom its route accepts, and not before that is known.

import { useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { WebPage } from '@breeze/shared';
import type { DiscoveredAssetApprovalStatus } from '../../discovery/DiscoveredAssetList';
import { ActionMenu, type ActionMenuItem } from '../../shared/ActionMenu';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { usePermissions } from '@/lib/permissions';
import { handleActionError } from '@/lib/runAction';
import { NetworkAssetWebUiButton, type WebUiHandle } from './NetworkAssetWebUiButton';
import { assetNameWithAddress } from './assetNameWithAddress';
import { buildDetailHash } from './settings/settingsHash';
import { useNetworkAssetMutations } from './settings/useNetworkAssetMutations';

export { assetNameWithAddress };

const MENU_TRIGGER =
  'inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground';
const stop = (e: SyntheticEvent) => e.stopPropagation();

export function NetworkAssetRowActions({ asset, webPages, snmp, approvalStatus, onViewDetails, onChanged }: {
  asset: { id: string; name: string; ipAddress: string | null };
  /** The pages the scan found. Left out by lists that do not carry them: the button then finds out on a press. */
  webPages?: readonly WebPage[];
  /** What the list knows of the asset's SNMP polling; without it the menu has no pause, resume or disable. */
  snmp?: { configured: boolean; isActive: boolean };
  /** Left out by lists that do not show the approval; the menu then has no approve or dismiss. */
  approvalStatus?: DiscoveredAssetApprovalStatus;
  /** Opens the list's own quick view of the asset, where it has one. */
  onViewDetails?: () => void;
  /** After a change the server accepted: read the list again. */
  onChanged?: () => unknown;
}) {
  const { t } = useTranslation('devices');
  const { approve, dismiss, patchSnmp, disableMonitoring } = useNetworkAssetMutations();
  const { can } = usePermissions();
  // As the routes ask: PATCH …/snmp, …/approve and …/dismiss; POST /tunnels/proxy-connect.
  const mayChange = can('devices', 'write');
  const mayOpenWebUi = can('devices', 'execute') && can('remote', 'access');
  const webUiOffered = mayOpenWebUi && asset.ipAddress !== null && asset.ipAddress !== '' && webPages?.length !== 0;
  const root = useRef<HTMLDivElement>(null);
  const webUi = useRef<WebUiHandle>(null);
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [askDisable, setAskDisable] = useState(false);
  // The list as it is when the change ends, not as it was when it started.
  const changed = useRef(onChanged);
  changed.current = onChanged;

  const run = async (change: () => Promise<unknown>, failed: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    try {
      await change();
      setAskDisable(false);
      await changed.current?.();
    } catch (err) {
      handleActionError(err, failed);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const href = `/devices/network/${asset.id}`;
  const testId = (action: string) => `network-row-${action}-${asset.id}`;
  const change = (id: string, label: string, request: () => Promise<unknown>, failed: string): ActionMenuItem =>
    ({ id, label, testId: testId(id), disabled: saving, onSelect: () => void run(request, failed) });

  const items: ActionMenuItem[] = [
    { id: 'open', label: t('discovery:assetDetailModal.peek.openDevicePage'), testId: testId('open'), href },
  ];
  if (webUiOffered) {
    items.push({ id: 'web-ui', label: t('networkDeviceDetailPage.openWebUi'), testId: testId('web-ui'), onSelect: () => webUi.current?.open() });
  }
  if (onViewDetails) {
    items.push({ id: 'details', label: t('discovery:discoveredAssetList.actions.viewDetails'), testId: testId('details'), onSelect: onViewDetails });
  }
  items.push({
    id: 'settings', label: t('networkDeviceDetailPage.settings.openMonitoringSettings'), testId: testId('settings'),
    href: `${href}#${buildDetailHash('overview', 'monitoring')}`,
  });
  if (mayChange && snmp?.configured) {
    const failed = t('networkDeviceDetailPage.settings.toasts.snmpSaveFailed');
    items.push(snmp.isActive
      ? change('pause', t('networkDeviceDetailPage.settings.monitoring.pause'), () => patchSnmp(asset.id, { isActive: false }), failed)
      : change('resume', t('networkDeviceDetailPage.settings.monitoring.resume'), () => patchSnmp(asset.id, { isActive: true }), failed));
    if (snmp.isActive) {
      items.push({
        id: 'disable', label: t('networkDeviceDetailPage.settings.monitoring.disable'), testId: testId('disable'),
        disabled: saving, onSelect: () => setAskDisable(true),
      });
    }
  }
  if (mayChange && approvalStatus && approvalStatus !== 'approved') {
    items.push(change('approve', t('networkDeviceDetailPage.settings.danger.approve'), () => approve(asset.id),
      t('networkDeviceDetailPage.settings.toasts.approveFailed')));
  }
  if (mayChange && approvalStatus && approvalStatus !== 'dismissed') {
    items.push(change('dismiss', t('networkDeviceDetailPage.settings.danger.dismiss'), () => dismiss(asset.id),
      t('networkDeviceDetailPage.settings.toasts.dismissFailed')));
  }

  return (
    // The row itself opens the asset on a click; the menu and the question are drawn elsewhere but report to it too.
    <div ref={root} className="flex cursor-auto items-center justify-end gap-1" onClick={stop}>
      {/* Mounted without a page too: a list that is read again must not take an open panel away. */}
      {mayOpenWebUi && <NetworkAssetWebUiButton assetId={asset.id} offered={webUiOffered} webPages={webPages} handle={webUi} within={root} />}
      <ActionMenu
        label={t('common:list.row.menuLabel', { name: asset.name })}
        items={items}
        testId={testId('menu')}
        triggerClassName={MENU_TRIGGER}
      />
      <ConfirmDialog
        open={askDisable}
        onClose={() => { if (!inFlight.current) setAskDisable(false); }}
        isLoading={saving}
        title={t('networkDeviceDetailPage.settings.monitoring.disableTitle')}
        message={t('networkDeviceDetailPage.settings.monitoring.disableMessage', { asset: assetNameWithAddress(asset) })}
        confirmTestId="network-row-disable-confirm"
        onConfirm={() => void run(() => disableMonitoring(asset.id), t('networkDeviceDetailPage.settings.toasts.monitoringDisableFailed'))}
      />
    </div>
  );
}

export default NetworkAssetRowActions;
