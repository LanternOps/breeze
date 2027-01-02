// "Open Web UI" on a row of a list of network assets. A row does not carry the
// agent that found the asset, and often not its web pages, so each press reads
// the asset as its record does, and then opens the record's own panel, or says
// that the asset has no page. Nothing of a read is kept once its panel is
// closed: a scan may have found other pages by the next press. The panel's code
// is loaded beside the first read: a list is mostly left without a press.

import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type RefObject, type SyntheticEvent } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { showToast } from '../../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { useLoadedCode } from '@/lib/useLoadedCode';
import type { WebPage, WebPages } from '@breeze/shared';
import { latestSighting } from './lastSeen';
import { resolveAssetTimezone } from './reachabilityCopy';
import type { ProxyConnectPopover } from './ProxyConnectPopover';
import { useNetworkAsset } from './useNetworkAsset';
import { WEB_UI_PILL_CLASS } from './webUi';

const loadPanel = () => import('./ProxyConnectPopover').then((file) => file.ProxyConnectPopover);

/** `open`: the panel is there and draws its own button in place of this one. */
type Phase = 'idle' | 'loading' | 'open';

/** One press: reads the asset, and draws its panel until that is closed. */
function WebUiPress({ assetId, onReady, onNoPage, onFailed, onClosed, onAnnounce }: {
  assetId: string;
  /** Tells whether the user still waits at the button: only then the panel opens, since it takes the keyboard. */
  onReady: () => boolean;
  /** The asset was read and has no page to open. */
  onNoPage: (state: WebPages['state']) => void;
  /** `null`: the code of the panel did not arrive. */
  onFailed: (message: string | null) => void;
  onClosed: () => void;
  onAnnounce: (message: string) => void;
}) {
  const { asset, extras, error, devices, devicesError, devicesLoaded, moreAgents, fetchDevices } = useNetworkAsset(assetId);
  const { code: Panel, failed: noPanel } = useLoadedCode<typeof ProxyConnectPopover>(loadPanel, true);
  const [ready, setReady] = useState(false);
  const callbacks = useRef({ onReady, onNoPage, onFailed });
  callbacks.current = { onReady, onNoPage, onFailed };
  const web = asset?.webPages;
  const hasPage = web?.state === 'found';

  useEffect(() => {
    if (error) callbacks.current.onFailed(error);
  }, [error]);
  useEffect(() => {
    if (!ready && web && !hasPage) callbacks.current.onNoPage(web.state);
  }, [ready, web, hasPage]);
  useEffect(() => {
    // An asset without a page needs no panel, and its own message says so.
    if (noPanel && hasPage) callbacks.current.onFailed(null);
  }, [noPanel, hasPage]);
  useEffect(() => {
    // Not before the agents answered: until then the panel would say that none is online.
    if (ready || !Panel || !hasPage || !(devicesLoaded || devicesError)) return;
    if (callbacks.current.onReady()) setReady(true);
  }, [ready, Panel, hasPage, devicesLoaded, devicesError]);

  if (!asset || !ready || !Panel) return null;
  return (
    <Panel
      variant="row"
      defaultOpen
      onOpenChange={(open) => { if (!open) onClosed(); }}
      assetId={asset.id}
      assetIp={asset.ip}
      pages={web?.pages}
      lastSeenAt={latestSighting(asset.lastSeen, extras.reachability ?? null)}
      timezone={resolveAssetTimezone(extras.siteTimezone)}
      suggestedBridgeDeviceId={extras.suggestedBridgeDeviceId ?? null}
      devices={devices}
      devicesError={devicesError}
      onRetryDevices={fetchDevices}
      moreAgents={moreAgents}
      onAnnounce={onAnnounce}
    />
  );
}

const stop = (e: SyntheticEvent) => e.stopPropagation();

/** Opens the panel as a press on the button does, for the row menu beside it. */
export type WebUiHandle = { open(): void };

export function NetworkAssetWebUiButton({ assetId, offered = true, webPages, handle, within }: {
  assetId: string;
  /** False when the list knows of no page. A panel that is open, or on its way, stays all the same. */
  offered?: boolean;
  /** What the list knows of the pages: a change starts a read that has no answer yet over. */
  webPages?: readonly WebPage[];
  handle?: Ref<WebUiHandle>;
  /** The row's action area: a user whose focus is in it still waits for the panel. Its first button takes the focus when this one goes. Defaults to the button. */
  within?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('devices');
  const [phase, setPhase] = useState<Phase>('idle');
  const loading = phase === 'loading';
  // One number per read, so that nothing of an earlier one is left.
  const [read, setRead] = useState(0);
  // The panel is gone when the opened tab is told of, so the text lives here.
  const [liveMessage, setLiveMessage] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  const press = () => {
    if (phase !== 'idle') return;
    setLiveMessage('');
    setRead((n) => n + 1);
    setPhase('loading');
  };
  useImperativeHandle(handle, () => ({ open: press }));

  // By value: a list that is read again brings new objects with the same pages.
  const known = JSON.stringify(webPages ?? null);
  const knownAtRead = useRef(known);
  useEffect(() => {
    if (knownAtRead.current === known) return;
    knownAtRead.current = known;
    if (loading) setRead((n) => n + 1);
  }, [known, loading]);

  const userIsHere = () => {
    const active = document.activeElement;
    return !active || active === document.body || (within ?? root).current?.contains(active) === true;
  };
  /** Back to the button; the focus follows only a person who is still at it. */
  const finish = () => {
    returnFocus.current = userIsHere();
    setPhase('idle');
  };
  useLayoutEffect(() => {
    if (phase !== 'idle' || !returnFocus.current) return;
    returnFocus.current = false;
    (button.current ?? within?.current?.querySelector('button'))?.focus();
  }, [phase, within]);

  const announce = useCallback((message: string) => setLiveMessage(message), []);

  if (!offered && phase === 'idle' && !liveMessage) return null;
  return (
    // The row itself opens the record on a click. The label stays on one line in a narrow table,
    // on this button and on the panel's own (both say `aria-expanded`); the panel's text wraps.
    <div ref={root} className="inline-block shrink-0 cursor-auto [&_button[aria-expanded]]:whitespace-nowrap" onClick={stop}>
      {phase !== 'open' && (offered || loading) && (
        <button
          ref={button}
          type="button"
          data-testid={`network-row-open-web-ui-${assetId}`}
          aria-expanded={false}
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
        <WebUiPress
          key={read}
          assetId={assetId}
          onReady={() => {
            const here = userIsHere();
            setPhase(here ? 'open' : 'idle');
            return here;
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
            finish();
          }}
          onFailed={(message) => {
            showToast({ type: 'error', message: message ?? `${t('common:stateParts.error.title')}. ${t('common:stateParts.code.loadFailedHint')}` });
            finish();
          }}
          onClosed={finish}
          onAnnounce={announce}
        />
      )}
      {read > 0 && <span className="sr-only" role="status">{liveMessage}</span>}
    </div>
  );
}

export default NetworkAssetWebUiButton;
