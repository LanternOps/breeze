/**
 * VM host nesting on the device list (#14460), as the earlier list drew it
 * (#2308): within the page shown, the guest VMs of a VM host are drawn
 * directly under their host, which keeps its sorted place. The host carries the
 * expand/collapse control and the guest count; guests carry the nesting mark;
 * host and guests carry the group's left edge. A collapsed host leaves its
 * guests out and shows one "N guest VMs hidden" line in their place.
 *
 * The grouping is `groupLinkedDevices` (linkedDevices.ts), with the multi-boot
 * heuristics off: multi-boot groups stay plain rows in the server's order.
 * A host and a guest on different pages are drawn ungrouped.
 */
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, CornerDownRight } from 'lucide-react';
import type { DeviceRow } from '../../../lib/deviceList/types';
import type { ArrangedRow } from '../../shared/list/types';
import { groupLinkedDevices } from '../linkedDevices';

function hostLabel(row: DeviceRow): string {
  return row.displayName || row.hostname;
}

/** Each guest nested on this page, by device id: its host's name. */
export function vmGuestHostLabels(rows: DeviceRow[]): Map<string, string> {
  const plan = groupLinkedDevices(rows, false);
  const hostByGroup = new Map<string, DeviceRow>();
  for (const r of plan) if (r.vmRole === 'host' && r.vmGroupId) hostByGroup.set(r.vmGroupId, r.device);
  const labels = new Map<string, string>();
  for (const r of plan) {
    const host = r.vmRole === 'guest' && r.vmGroupId ? hostByGroup.get(r.vmGroupId) : undefined;
    if (host) labels.set(r.device.id, hostLabel(host));
  }
  return labels;
}

export interface VmHostNesting {
  arrangeRows(rows: DeviceRow[]): ArrangedRow<DeviceRow>[];
}

/**
 * The device list's `arrangeRows`. Collapsed hosts are remembered for this
 * visit only, keyed by link group; every host starts expanded. With `grid`
 * nothing is collapsed: the grid draws no toggle, so it only orders.
 */
export function useVmHostNesting({ testId, grid }: { testId: string; grid: boolean }): VmHostNesting {
  const { t } = useTranslation('devices');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((groupId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const arrangeRows = useCallback(
    (rows: DeviceRow[]): ArrangedRow<DeviceRow>[] => {
      const plan = groupLinkedDevices(rows, false);
      const hostByGroup = new Map<string, DeviceRow>();
      for (const r of plan) if (r.vmRole === 'host' && r.vmGroupId) hostByGroup.set(r.vmGroupId, r.device);

      const out: ArrangedRow<DeviceRow>[] = [];
      for (const { device, vmRole, vmGroupId, vmGuestCount } of plan) {
        const host = vmGroupId ? hostByGroup.get(vmGroupId) : undefined;
        if (!vmRole || !vmGroupId || !host) {
          out.push({ row: device });
          continue;
        }
        const closed = !grid && collapsed.has(vmGroupId);
        if (vmRole === 'guest') {
          if (closed) continue;
          const guestOf = t('deviceListV2.vmHost.guestOf', { host: hostLabel(host) });
          out.push({
            row: device,
            grouped: true,
            lead: (
              <span
                className="inline-flex items-center pl-3 text-muted-foreground"
                title={guestOf}
                data-testid={`${testId}-vm-guest-${device.id}`}
              >
                <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="sr-only">{guestOf}</span>
              </span>
            ),
          });
          continue;
        }
        const count = vmGuestCount ?? 0;
        const name = hostLabel(device);
        out.push({
          row: device,
          grouped: true,
          lead: (
            <button
              type="button"
              aria-expanded={!closed}
              aria-label={
                closed
                  ? t('deviceListV2.vmHost.show', { count, host: name })
                  : t('deviceListV2.vmHost.hide', { count, host: name })
              }
              title={t('deviceListV2.vmHost.hostTitle', { count })}
              onClick={() => toggle(vmGroupId)}
              className="inline-flex h-6 items-center gap-0.5 rounded px-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              data-testid={`${testId}-vm-toggle-${device.id}`}
            >
              {closed ? (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span className="tabular-nums" aria-hidden="true">
                {count}
              </span>
            </button>
          ),
          after: closed ? (
            <button
              type="button"
              onClick={(event) => {
                // The line goes away on expand: focus moves to the host's toggle
                // in the same layout (table or cards), so the keyboard keeps its place.
                const hostToggle = event.currentTarget
                  .closest('table, ul')
                  ?.querySelector<HTMLElement>(`[data-testid="${testId}-vm-toggle-${device.id}"]`);
                toggle(vmGroupId);
                if (hostToggle) requestAnimationFrame(() => hostToggle.focus());
              }}
              className="inline-flex items-center gap-1.5 pl-6 text-xs text-muted-foreground hover:text-foreground hover:underline"
              data-testid={`${testId}-vm-expand-${device.id}`}
            >
              <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
              {t('deviceListV2.vmHost.hidden', { count })}
            </button>
          ) : undefined,
        });
      }
      return out;
    },
    [collapsed, grid, t, testId, toggle],
  );

  return { arrangeRows };
}
