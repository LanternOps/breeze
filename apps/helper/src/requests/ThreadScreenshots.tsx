import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useT, useUiContext } from '../i18n/uiContext';
import { loadThumbnail, retryThumbnail, SCREENSHOT_TYPES, type ShotErrorKind } from './attachments';
import { useRequestsStore, type RequestMessage, type Shot } from './requestsStore';
import { useObjectUrl } from './ScreenshotPicker';
import './screenshots.css';

/** Refusals that sending the same image again cannot fix. */
const FINAL: ReadonlySet<ShotErrorKind> = new Set(['too_large', 'dimensions_too_large', 'unsupported_type']);

const isScreenshot = (type: string) => (SCREENSHOT_TYPES as readonly string[]).includes(type.toLowerCase());

/** Re-render once `at` (epoch ms) has passed; true while it is still ahead. */
export function useWaitUntil(at: number | null): boolean {
  const [, tick] = useState(0);
  const ahead = at !== null && Date.now() < at;
  useEffect(() => {
    if (at === null) return;
    const left = at - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [at, ahead]);
  return ahead;
}

function timeOf(at: number, locale: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
  try {
    return new Intl.DateTimeFormat(locale, options).format(at);
  } catch {
    return new Intl.DateTimeFormat('en', options).format(at);
  }
}

/** Why a screenshot did not go, and when Try again comes back, in plain words. */
export function ShotProblem({ shot }: { shot: Shot }) {
  const t = useT();
  const { locale } = useUiContext();
  const waiting = useWaitUntil(shot.retryAt);
  if (!shot.error) return null;
  return (
    <>
      <p className="ws-request-error" role="alert">
        {t(`requests.shot.error.${shot.error}`)}
      </p>
      {waiting && shot.retryAt !== null && <p>{t('requests.shot.retryAt', { time: timeOf(shot.retryAt, locale) })}</p>}
    </>
  );
}

/**
 * The screenshot from the send form that did not go with the request:
 * "Your request was sent. The screenshot was not." with Try again (off
 * until any `Retry-After` has passed) and Remove. On a request that has ended
 * only Remove is left.
 */
export function ShotRetry({ id, ended = false }: { id: string; ended?: boolean }) {
  const t = useT();
  const shot = useRequestsStore((s) => s.shots[id]);
  const { retryShot, setShot } = useRequestsStore.getState();
  const waiting = useWaitUntil(shot?.retryAt ?? null);
  const [sent, setSent] = useState(false);

  if (!shot || !shot.followUp) {
    return (
      <p className="ws-sr-only" role="status">
        {sent ? t('requests.shot.sent') : ''}
      </p>
    );
  }
  if (shot.busy && !shot.error) {
    return (
      <p className="ws-request-sys" role="status">
        {t('requests.shot.sending')}
      </p>
    );
  }
  const retry = async () => {
    await retryShot(id);
    if (!useRequestsStore.getState().shots[id]) setSent(true);
  };
  return (
    <div className="ws-shot-retry" data-testid="shot-retry">
      {shot.error === 'failed' ? (
        // The generic failure is this line itself: it is said once.
        <p className="ws-request-error" role="alert">
          {t('requests.shot.notSent')}
        </p>
      ) : (
        <>
          <p>{t('requests.shot.notSent')}</p>
          <ShotProblem shot={shot} />
        </>
      )}
      <div className="ws-shot-actions">
        {!ended && !(shot.error && FINAL.has(shot.error)) && (
          <button type="button" className="ws-button-primary" disabled={waiting || shot.busy} onClick={() => void retry()}>
            {t('requests.shot.retry')}
          </button>
        )}
        <button type="button" className="ws-button-ghost" disabled={shot.busy} onClick={() => setShot(id, null)}>
          {t('requests.shot.remove')}
        </button>
      </div>
    </div>
  );
}

/** A polite line on a request whose moving screenshot was let go, with Close. */
export function ShotNotMoved({ id }: { id: string }) {
  const t = useT();
  const shown = useRequestsStore((s) => !!s.shotsNotMoved[id]);
  return (
    <div role="status" className="ws-shot-not-moved">
      {shown && (
        <p>
          {t('requests.shot.notMoved')}{' '}
          <button type="button" className="ws-link" onClick={() => useRequestsStore.getState().dismissShotNotMoved(id)}>
            {t('requests.shot.close')}
          </button>
        </p>
      )}
    </div>
  );
}

/**
 * A message's screenshots. Each one is downloaded once per session through
 * the head's request ID (`requestId`) and shown from a `blob:` URL this view
 * makes and revokes; other attachment types are named, not fetched.
 */
export function MessageShots({ requestId, attachments }: { requestId: string; attachments: RequestMessage['attachments'] }) {
  if (!attachments.length) return null;
  return (
    <div className="ws-msg-shots">
      {attachments.map((a) =>
        isScreenshot(a.contentType) ? (
          <Thumbnail key={a.id} requestId={requestId} attachmentId={a.id} />
        ) : (
          <span key={a.id} className="ws-msg-shot-file" dir="auto">
            {a.filename}
          </span>
        ),
      )}
    </div>
  );
}

function Thumbnail({ requestId, attachmentId }: { requestId: string; attachmentId: string }) {
  const t = useT();
  const [blob, setBlob] = useState<Blob | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  // Bumped by Try again on a thumbnail that could not be fetched.
  const [attempt, setAttempt] = useState(0);
  const url = useObjectUrl(blob);
  const thumb = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    void loadThumbnail(requestId, attachmentId).then((b) => {
      if (!live) return;
      setFailed(!b);
      if (b) setBlob(b);
    });
    return () => {
      live = false;
    };
  }, [requestId, attachmentId, attempt]);

  useEffect(() => {
    if (open) close.current?.focus();
  }, [open]);

  if (failed) {
    return (
      <span className="ws-msg-shot-missing">
        {t('requests.shot.loadFailed')}{' '}
        <button
          type="button"
          className="ws-link"
          onClick={() => {
            retryThumbnail(attachmentId);
            setAttempt((n) => n + 1);
          }}
        >
          {t('requests.shot.retry')}
        </button>
      </span>
    );
  }
  if (!url) return null;
  const hide = () => {
    setOpen(false);
    thumb.current?.focus();
  };
  return (
    <>
      <button
        ref={thumb}
        type="button"
        className="ws-msg-shot"
        aria-label={t('requests.shot.open')}
        onClick={() => setOpen(true)}
      >
        <img className="ws-shot-image" src={url} alt={t('requests.shot.thumbAlt')} />
      </button>
      {/* On the page body, so the viewer is not read as part of the conversation log. */}
      {open &&
        createPortal(
          <div
            className="ws-shot-viewer"
            role="dialog"
            aria-modal="true"
            aria-label={t('requests.shot.viewer')}
            onKeyDown={(e) => {
              if (e.key === 'Escape') hide();
              // Close is the only control: keep focus inside the viewer.
              if (e.key === 'Tab') {
                e.preventDefault();
                close.current?.focus();
              }
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) hide();
            }}
          >
            <img src={url} alt={t('requests.shot.thumbAlt')} />
            <button ref={close} type="button" className="ws-button-primary" onClick={hide}>
              {t('requests.shot.close')}
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
