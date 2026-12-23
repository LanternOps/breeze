import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { getViewerDownloadInfo } from '@/lib/viewerDownload';
import { BackToDevice, PRIMARY, SECONDARY, StateCard } from './StateCard';

/** The first two come from the check before a session, the others from a session that showed no picture. */
export type UnsupportedVariant = 'no-webrtc' | 'no-h264' | 'decode' | 'present';

export function unsupportedTitle(t: TFunction<'remote'>, variant: UnsupportedVariant): string {
  switch (variant) {
    case 'decode': return t('browserDesktop.unsupported.decodeTitle');
    case 'present': return t('browserDesktop.unsupported.presentTitle');
    default: return t('browserDesktop.unsupported.title');
  }
}

function unsupportedBody(t: TFunction<'remote'>, variant: UnsupportedVariant): string {
  switch (variant) {
    case 'no-webrtc': return t('browserDesktop.unsupported.noWebrtc');
    case 'no-h264': return t('browserDesktop.unsupported.noH264');
    default: return t('browserDesktop.unsupported.afterSession');
  }
}

interface Props {
  deviceId: string;
  variant: UnsupportedVariant;
  /** Not a Chromium browser: it may offer H.264 before it has the plugin that decodes it. */
  pluginMayBeLoading?: boolean;
}

export function UnsupportedBrowserCard({ deviceId, variant, pluginMayBeLoading = false }: Props) {
  const { t } = useTranslation('remote');
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const viewer = getViewerDownloadInfo();

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };

  return (
    <StateCard
      testId="browser-desktop-unsupported"
      data={{ variant }}
      title={unsupportedTitle(t, variant)}
      settle={variant === 'decode' || variant === 'present'}
      actions={(
        <>
          {/* The card focuses this link, and Astro would fetch the installer for that alone. */}
          {viewer && (
            <a href={viewer.url} download data-astro-prefetch="false" data-testid="browser-desktop-download-viewer" data-main-action className={PRIMARY}>
              {t('browserDesktop.actions.downloadViewer')}
            </a>
          )}
          <button
            type="button"
            onClick={() => { void copyLink(); }}
            data-testid="browser-desktop-copy-link"
            data-main-action
            className={SECONDARY}
          >
            <span aria-live="polite">
              {copy === 'copied' ? t('browserDesktop.actions.linkCopied') : t('browserDesktop.actions.copyLink')}
            </span>
          </button>
          <BackToDevice deviceId={deviceId} />
        </>
      )}
    >
      <p>{unsupportedBody(t, variant)}</p>
      {variant === 'decode' && pluginMayBeLoading && <p>{t('browserDesktop.unsupported.pluginLoading')}</p>}
      {copy === 'failed' && (
        <p role="alert" data-testid="browser-desktop-copy-failed" className="text-destructive-ink">
          {t('browserDesktop.actions.copyFailed')}
        </p>
      )}
    </StateCard>
  );
}
