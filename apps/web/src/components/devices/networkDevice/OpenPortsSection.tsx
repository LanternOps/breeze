// The "Open ports" card: the port/service list (capped behind a "Show all"
// toggle so a wide scan can't dominate the section), plus the per-port Open
// Web UI trigger and the insecure/kind badges. The expand/collapse state is
// controlled by the parent page (not local) because this card unmounts
// whenever the Monitoring tab is active — local state would silently reset
// "Show all" on every tab round-trip.

import { useRef, useState, type RefObject } from 'react';
import type { WebPage } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { describePort } from '../../discovery/portCatalog';
import type { OpenPortEntry } from '../../networkAssets/assetTypes';
import { Section } from './primitives';
import { PORT_KIND_LABEL_KEYS } from './format';
import { ProxyConnectPopover, useMayOpenWebUi } from './ProxyConnectPopover';
import type { DeviceOption, MoreAgents } from './types';

// A wide scan can turn up dozens of open ports; cap the row list at this many
// before it dominates the section, behind a "Show all" toggle.
const PORTS_VISIBLE_LIMIT = 12;

export function OpenPortsSection({
  sectionRef,
  openPorts,
  webPages,
  lastSeenAt,
  timezone,
  assetId,
  assetIp,
  suggestedBridgeDeviceId,
  devices,
  devicesError,
  onRetryDevices,
  moreAgents,
  onAnnounce,
  expanded,
  onToggle,
}: {
  sectionRef?: RefObject<HTMLDivElement | null>;
  openPorts: OpenPortEntry[];
  /** The pages the scan found: only their ports get an Open button. */
  webPages: readonly WebPage[];
  lastSeenAt: string | null;
  timezone: string;
  assetId: string;
  assetIp: string;
  suggestedBridgeDeviceId: string | null;
  devices: DeviceOption[];
  devicesError: boolean;
  onRetryDevices: () => void;
  moreAgents?: MoreAgents | null;
  onAnnounce: (message: string) => void;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation('devices');
  const list = useRef<HTMLDivElement>(null);
  const mayOpenWebUi = useMayOpenWebUi();
  // The row whose panel is open. It stays where it was until the panel is
  // closed, also when a refresh no longer brings its port or its page.
  const [held, setHeld] = useState<{ entry: OpenPortEntry; index: number } | null>(null);
  const rows = expanded ? [...openPorts] : openPorts.slice(0, PORTS_VISIBLE_LIMIT);
  if (held && !rows.some((p) => p.port === held.entry.port)) rows.splice(held.index, 0, held.entry);
  // One port can be listed twice (tcp and udp), so a key is its number and
  // which one of them it is; the place in the list changes with a refresh.
  const seen = new Map<number, number>();
  const keyOf = (port: number) => {
    const nth = seen.get(port) ?? 0;
    seen.set(port, nth + 1);
    return `${port}-${nth}`;
  };

  return (
    <Section
      sectionRef={sectionRef}
      title={
        <>
          {t('networkDeviceDetailPage.sections.openPorts')}{' '}
          <span className="font-normal text-muted-foreground">
            · <span data-testid="network-detail-ports-count">{openPorts.length}</span>
          </span>
        </>
      }
      testId="network-detail-ports"
    >
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('networkDeviceDetailPage.emptyPorts')}</p>
      ) : (
        <div ref={list}>
          <div className="divide-y divide-border">
            {rows.map((p, index) => {
              const info = describePort(p.port, p.service);
              const page = webPages.find((w) => w.port === p.port);
              const kindLabelKey = PORT_KIND_LABEL_KEYS[info.kind];
              const kindLabel = kindLabelKey ? t(/* i18n-dynamic */ kindLabelKey) : '';
              return (
                <div
                  key={keyOf(p.port)}
                  className={`flex gap-3 py-1.5 ${info.risky ? 'items-start' : 'items-center'}`}
                >
                  <span
                    data-testid="network-detail-port-number"
                    className="w-14 shrink-0 text-right font-mono tabular-nums text-sm"
                  >
                    {p.port}
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-sm">{info.label}</span>
                    {info.risky && (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('networkDeviceDetailPage.ports.insecureHint')}
                      </p>
                    )}
                  </div>
                  {mayOpenWebUi && (page || held?.entry.port === p.port) ? (
                    <ProxyConnectPopover
                      assetId={assetId}
                      assetIp={assetIp}
                      pages={page ? [page] : []}
                      onOpenChange={(open) => setHeld(open ? { entry: p, index } : null)}
                      focusFallback={() => list.current?.querySelector('button')}
                      lastSeenAt={lastSeenAt}
                      timezone={timezone}
                      suggestedBridgeDeviceId={suggestedBridgeDeviceId}
                      devices={devices}
                      devicesError={devicesError}
                      onRetryDevices={onRetryDevices}
                      moreAgents={moreAgents}
                      onAnnounce={onAnnounce}
                    />
                  ) : info.risky ? (
                    <span className="shrink-0 rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-xs text-warning">
                      {t('networkDeviceDetailPage.ports.insecure')}
                    </span>
                  ) : kindLabel ? (
                    <span className="shrink-0 text-xs text-muted-foreground">{kindLabel}</span>
                  ) : null}
                </div>
              );
            })}
          </div>
          {openPorts.length > PORTS_VISIBLE_LIMIT && (
            <button
              type="button"
              data-testid="network-detail-ports-toggle"
              onClick={onToggle}
              className="mt-2 text-xs text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {expanded
                ? t('networkDeviceDetailPage.showFewerPorts')
                : t('networkDeviceDetailPage.showAllPorts', { count: openPorts.length })}
            </button>
          )}
        </div>
      )}
    </Section>
  );
}
