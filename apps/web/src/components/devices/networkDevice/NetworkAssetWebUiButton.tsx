// "Open Web UI" on a row of a list of network assets. A row does not carry the
// asset's ports or the agent that found it, so the first press reads the asset
// as its record does, and then opens the record's own panel.

import { useEffect, useImperativeHandle, useRef, useState, type Ref, type RefObject, type SyntheticEvent } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { showToast } from '../../shared/Toast';
import { isWebPort, sortPorts } from '../../discovery/portCatalog';
import { ProxyConnectPopover, WEB_UI_PILL_CLASS } from './ProxyConnectPopover';
import { useNetworkAsset } from './useNetworkAsset';

type Phase = 'idle' | 'loading' | 'ready';

function LoadedWebUi({ assetId, openRequest, onReady, onFailed }: {
  assetId: string;
  openRequest: number;
  /** Tells whether the user still waits at the button: only then the panel opens, since it takes the keyboard. */
  onReady: () => boolean;
  onFailed: (message: string) => void;
}) {
  const { asset, extras, error, liveMessage, announce, devices, devicesError, devicesLoaded, fetchDevices } = useNetworkAsset(assetId);
  // Not before the agents answered: until then the panel would say that none is online.
  const [ready, setReady] = useState<{ open: boolean } | null>(null);
  const callbacks = useRef({ onReady, onFailed });
  callbacks.current = { onReady, onFailed };

  useEffect(() => {
    if (error) callbacks.current.onFailed(error);
  }, [error]);
  useEffect(() => {
    if (ready || !asset || !(devicesLoaded || devicesError)) return;
    setReady({ open: callbacks.current.onReady() });
  }, [ready, asset, devicesLoaded, devicesError]);

  if (!asset || !ready) return null;
  const webPort = sortPorts(asset.openPorts ?? []).find((p) => isWebPort(p.port, p.service));
  return (
    <>
      <ProxyConnectPopover
        variant="row"
        defaultOpen={ready.open}
        openRequest={openRequest}
        assetId={asset.id}
        assetIp={asset.ip}
        port={webPort?.port ?? 443}
        service={webPort?.service}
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
