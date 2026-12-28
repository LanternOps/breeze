// "Open Web UI" on a row of a list of network assets. A row does not carry the
// agent that found the asset, and often not its web pages, so the first press
// reads the asset as its record does, and then opens the record's own panel, or
// says that the asset has no page.

import { useEffect, useImperativeHandle, useRef, useState, type Ref, type RefObject, type SyntheticEvent } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { showToast } from '../../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import type { WebPages } from '@breeze/shared';
import { latestSighting } from './lastSeen';
import { resolveAssetTimezone } from './reachabilityCopy';
import { ProxyConnectPopover, WEB_UI_PILL_CLASS } from './ProxyConnectPopover';
import { useNetworkAsset } from './useNetworkAsset';

type Phase = 'idle' | 'loading' | 'ready';

function LoadedWebUi({ assetId, openRequest, onReady, onNoPage, onFailed }: {
  assetId: string;
  openRequest: number;
  /** Tells whether the user still waits at the button: only then the panel opens, since it takes the keyboard. */
  onReady: () => boolean;
  /** The asset was read and has no page to open. */
  onNoPage: (state: WebPages['state']) => void;
  onFailed: (message: string) => void;
}) {
  const { asset, extras, error, liveMessage, announce, devices, devicesError, devicesLoaded, fetchDevices } = useNetworkAsset(assetId);
  // Not before the agents answered: until then the panel would say that none is online.
  const [ready, setReady] = useState<{ open: boolean } | null>(null);
  const callbacks = useRef({ onReady, onNoPage, onFailed });
  callbacks.current = { onReady, onNoPage, onFailed };
  const web = asset?.webPages;
  const hasPage = web?.state === 'found';
  // The last pages read: a later read without a page must not leave the panel empty.
  const pages = useRef<WebPages['pages']>([]);
  if (web && hasPage) pages.current = web.pages;

  useEffect(() => {
    if (error) callbacks.current.onFailed(error);
  }, [error]);
  useEffect(() => {
    if (!ready && web && !hasPage) callbacks.current.onNoPage(web.state);
  }, [ready, web, hasPage]);
  useEffect(() => {
    if (ready || !hasPage || !(devicesLoaded || devicesError)) return;
    setReady({ open: callbacks.current.onReady() });
  }, [ready, hasPage, devicesLoaded, devicesError]);

  if (!asset || !ready) return null;
  return (
    <>
      <ProxyConnectPopover
        variant="row"
        defaultOpen={ready.open}
        openRequest={openRequest}
        assetId={asset.id}
        assetIp={asset.ip}
        pages={pages.current}
        lastSeenAt={latestSighting(asset.lastSeen, extras.reachability ?? null)}
        timezone={resolveAssetTimezone(extras.siteTimezone)}
        suggestedBridgeDeviceId={extras.suggestedBridgeDeviceId ?? null}
        devices={devices}
        devicesError={devicesError}
        onRetryDevices={fetchDevices}
        onAnnounce={announce}
      />
      <span className="sr-only" role="status">{liveMessage}</span>
    </>
  );
}

const stop = (e: SyntheticEvent) => e.stopPropagation();

/** Opens the panel as a press on the button does, for the row menu beside it. */
export type WebUiHandle = { open(): void };

export function NetworkAssetWebUiButton({ assetId, handle, within }: {
  assetId: string;
  handle?: Ref<WebUiHandle>;
  /** The row's action area: a user whose focus is in it still waits for the panel. Defaults to the button. */
  within?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('devices');
  const [phase, setPhase] = useState<Phase>('idle');
  const loading = phase === 'loading';
  const [openRequest, setOpenRequest] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const press = () => {
    if (phase === 'idle') setPhase('loading');
    else if (phase === 'ready') setOpenRequest((n) => n + 1);
  };
  useImperativeHandle(handle, () => ({ open: press }));
  return (
    // The row itself opens the record on a click.
    <div ref={root} className="inline-block cursor-auto" onClick={stop}>
      {phase !== 'ready' && (
        <button
          type="button"
          data-testid={`network-row-open-web-ui-${assetId}`}
          aria-busy={loading}
          aria-disabled={loading}
          onClick={press}
          className={WEB_UI_PILL_CLASS}
        >
          {loading
            ? <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
            : <ExternalLink aria-hidden="true" className="h-3 w-3" />}
          {t('networkDeviceDetailPage.openWebUi')}
        </button>
      )}
      {phase !== 'idle' && (
        <LoadedWebUi
          assetId={assetId}
          openRequest={openRequest}
          onReady={() => {
            setPhase('ready');
            const active = document.activeElement;
            return !active || active === document.body || (within ?? root).current?.contains(active) === true;
          }}
          onNoPage={(state) => {
            showToast({
              type: 'info',
              message: state === 'none' ? t('networkDeviceDetailPage.webPages.none') : t('networkDeviceDetailPage.webPages.unchecked'),
              action: {
                label: t('discovery:assetDetailModal.peek.openDevicePage'),
                onClick: () => void navigateTo(`/devices/network/${assetId}`),
              },
              duration: 10_000,
            });
            setPhase('idle');
          }}
          onFailed={(message) => {
            showToast({ type: 'error', message });
            setPhase('idle');
          }}
        />
      )}
    </div>
  );
}

export default NetworkAssetWebUiButton;
