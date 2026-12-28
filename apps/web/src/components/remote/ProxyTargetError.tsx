import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { ENTITY_LINK_CLASS, entityHref } from '../shared/EntityLink';
import { ErrorState } from '../shared/states';
import { useStateRegion } from '../shared/states/StateRegion';
import { STATE_BUTTON } from '../shared/states/stateButton';
import { useRemoteDevice } from './useRemoteDevice';
import { otherWebPort, type ProxyTargetCode } from './proxyTargetCodes';

export interface ProxyTargetErrorProps {
  code: ProxyTargetCode;
  /** The device whose agent carries the connection, and the port it asked. */
  bridgeDeviceId: string | null;
  port: number;
  busy: boolean;
  /** Why the last button did not work. */
  actionError: string | null;
  /** The port that the last button asked for and that nobody has allowed for this device. */
  portNotAllowed: number | null;
  /** The network device whose page allows a port, when it is known. */
  assetId?: string;
  onRetry(): void;
  onTryPort(port: 80 | 443): void;
}

/**
 * The session is open, but the device did not serve its page: what it did, and
 * what to try. Drawn in the `StateRegion` of the page, in turn with its frame.
 */
export function ProxyTargetError(props: ProxyTargetErrorProps): JSX.Element {
  return (
    <div className="flex h-full items-start justify-center overflow-auto p-8">
      <div className="w-full max-w-lg">
        <TargetFailure {...props} />
      </div>
    </div>
  );
}

function TargetFailure({
  code, bridgeDeviceId, port, busy, actionError, portNotAllowed, assetId, onRetry, onTryPort,
}: ProxyTargetErrorProps): JSX.Element {
  const { t } = useTranslation('remote');
  const region = useStateRegion();
  // Read when the failure is drawn, not when the page opened: only then does "online" say something about it.
  const { data: bridge } = useRemoteDevice(code === 'target_timeout' ? bridgeDeviceId : null);
  const onlineBridge = bridge?.status === 'online' ? deviceDisplayLabel(bridge.displayName, bridge.hostname) : '';

  const { title, text } = ((): { title: string; text: string } => {
    switch (code) {
      case 'target_timeout':
        return {
          title: t('proxyTunnelPage.targetErrors.timeout.title', { port }),
          text: onlineBridge
            ? t('proxyTunnelPage.targetErrors.timeout.bodyBridgeOnline', { name: onlineBridge })
            : t('proxyTunnelPage.targetErrors.timeout.body'),
        };
      case 'target_refused':
        return {
          title: t('proxyTunnelPage.targetErrors.refused.title', { port }),
          text: t('proxyTunnelPage.targetErrors.refused.body'),
        };
      case 'target_unreachable':
        return {
          title: t('proxyTunnelPage.targetErrors.unreachable.title'),
          text: t('proxyTunnelPage.targetErrors.unreachable.body'),
        };
      case 'target_tls_failed':
        return {
          title: t('proxyTunnelPage.targetErrors.tlsFailed.title', { port }),
          text: t('proxyTunnelPage.targetErrors.tlsFailed.body'),
        };
      case 'target_not_http':
        return {
          title: t('proxyTunnelPage.targetErrors.notHttp.title', { port }),
          text: t('proxyTunnelPage.targetErrors.notHttp.body'),
        };
      case 'target_response_timeout':
        return {
          title: t('proxyTunnelPage.targetErrors.responseTimeout.title', { port }),
          text: t('proxyTunnelPage.targetErrors.responseTimeout.body'),
        };
      case 'target_connection_closed':
        return {
          title: t('proxyTunnelPage.targetErrors.connectionClosed.title', { port }),
          text: t('proxyTunnelPage.targetErrors.connectionClosed.body'),
        };
    }
  })();

  const otherPort = bridgeDeviceId ? otherWebPort(code, port) : null;
  // Not `disabled`, which would drop focus (as in ErrorState).
  const button = `${STATE_BUTTON} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`;
  return (
    <>
      <ErrorState testId="proxy-target-error" title={title} message={text} />
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          className={button}
          aria-disabled={busy || undefined}
          data-state-retry=""
          data-testid="proxy-target-error-retry"
          onClick={(event) => {
            if (busy) return;
            region?.retryStarted(event.currentTarget);
            onRetry();
          }}
        >
          {t('common:islandError.retry')}
        </button>
        {otherPort && (
          <button
            type="button"
            className={button}
            aria-disabled={busy || undefined}
            data-testid={`proxy-target-error-port-${otherPort}`}
            onClick={() => {
              if (!busy) onTryPort(otherPort);
            }}
          >
            {otherPort === 80 ? t('proxyTunnelPage.targetErrors.tryHttp') : t('proxyTunnelPage.targetErrors.tryHttps')}
          </button>
        )}
      </div>
      {(portNotAllowed !== null || actionError) && (
        <div role="alert" className="mt-2 text-sm text-destructive" data-testid="proxy-target-error-action">
          <p>{portNotAllowed !== null ? t('proxyTunnelPage.targetErrors.portNotAllowed', { port: portNotAllowed }) : actionError}</p>
          {portNotAllowed !== null && assetId && (
            <a href={entityHref('networkDevice', assetId)} className={ENTITY_LINK_CLASS}>
              {t('proxyTunnelPage.targetErrors.allowPort')}
            </a>
          )}
        </div>
      )}
    </>
  );
}
