import { useEffect, useRef, useState } from 'react';

import { useT } from '../i18n/uiContext';
import { usePartnerName } from '../shell/identity';
import { ImagePrepFailure, prepareImage, type ImagePrepError, type PreparedImage } from './imagePrep';
import { captureAvailable, captureScreen } from './screenCapture';
import './screenshots.css';

/** A `blob:` URL for `blob`, revoked when the blob changes or the view goes. */
export function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [blob]);
  return url;
}

const ACCEPT = 'image/png,image/jpeg,image/webp';

type Status = 'ready' | 'attached' | 'removed' | 'preparing' | 'busy' | null;

/**
 * Choose one screenshot for a message (#13240 W06): paste it, drop it, or
 * pick a file. The image is shown for approval with Attach and Remove
 * before anything leaves the window; the caller uploads only what was
 * attached, when the message is sent. A pasted or dropped file that is not
 * an image is ignored. Paste and drop work anywhere on the page while the
 * picker is shown.
 *
 * Where the desktop offers it (#13495), Capture screen opens the operating
 * system's own capture dialog; the person chooses what is captured there, and
 * the image comes back through the same `offer` as a pasted one. A result
 * that arrives after the picker has gone (the form closed, another request
 * opened: the reply box keys its picker by request) is discarded.
 */
export function ScreenshotPicker({
  attached,
  onAttach,
  onRemove,
  disabled = false,
}: {
  attached: PreparedImage | null;
  onAttach: (image: PreparedImage) => void;
  onRemove: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  const partner = usePartnerName();
  const input = useRef<HTMLInputElement>(null);
  const [candidate, setCandidate] = useState<PreparedImage | null>(null);
  const [error, setError] = useState<ImagePrepError | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [second, setSecond] = useState(false);
  const [canCapture, setCanCapture] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [captureFailed, setCaptureFailed] = useState(false);
  const mounted = useRef(true);
  const captureButton = useRef<HTMLButtonElement>(null);
  const fileButton = useRef<HTMLButtonElement>(null);
  const attachButton = useRef<HTMLButtonElement>(null);
  /** Where focus goes once the render that shows it is on screen. */
  const [focusTarget, setFocusTarget] = useState<'capture' | 'file' | 'attach' | null>(null);
  const shown = candidate ?? attached;
  const url = useObjectUrl(shown?.blob ?? null);

  // Read by the page-level listeners, which are added once.
  const live = useRef({ busy: false, holding: false, disabled, capturing: false });
  live.current.holding = !!shown;
  live.current.disabled = disabled;

  /** Prepare `file` for the preview. True when it is shown for approval. */
  const offer = async (file: File, quietNonImage: boolean): Promise<boolean> => {
    if (live.current.disabled) return false;
    if (live.current.holding || live.current.busy) {
      setSecond(true);
      return false;
    }
    live.current.busy = true;
    setError(null);
    setCaptureFailed(false);
    setSecond(false);
    setStatus('preparing');
    try {
      const image = await prepareImage(file);
      setCandidate(image);
      setStatus('ready');
      return true;
    } catch (err) {
      const kind = err instanceof ImagePrepFailure ? err.kind : 'unreadable';
      setStatus(null);
      if (!(quietNonImage && kind === 'not_image')) setError(kind);
      return false;
    } finally {
      live.current.busy = false;
    }
  };
  const offerRef = useRef(offer);
  offerRef.current = offer;

  useEffect(() => {
    mounted.current = true;
    void captureAvailable().then((yes) => mounted.current && setCanCapture(yes));
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!focusTarget) return;
    setFocusTarget(null);
    ({ capture: captureButton, file: fileButton, attach: attachButton })[focusTarget].current?.focus();
  }, [focusTarget]);

  const capture = async () => {
    if (live.current.disabled || live.current.holding || live.current.busy || capturing) return;
    setError(null);
    setCaptureFailed(false);
    setSecond(false);
    setStatus(null);
    setCapturing(true);
    // Paste and drop wait while the desktop's dialog is open.
    live.current.capturing = true;
    let result: Awaited<ReturnType<typeof captureScreen>>;
    try {
      result = await captureScreen();
    } finally {
      live.current.capturing = false;
    }
    if (!mounted.current) return; // the form closed or another request opened
    setCapturing(false);
    if (result.outcome === 'image') {
      const shown = await offer(result.file, false);
      if (mounted.current) setFocusTarget(shown ? 'attach' : 'capture');
      return;
    }
    // Rust has just said there is no capture here; after a failure, ask
    // again (a portal that restarted may be back).
    // Another capture (an earlier click, perhaps in another request) still
    // has the desktop's dialog open: say so, politely.
    if (result.outcome === 'busy') setStatus('busy');
    let still = result.outcome !== 'unavailable';
    if (result.outcome === 'failed') {
      still = await captureAvailable();
      if (!mounted.current) return;
      setCaptureFailed(true);
    }
    setCanCapture(still);
    setFocusTarget(still ? 'capture' : 'file');
  };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (live.current.disabled || live.current.capturing) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const item = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'));
      const file = item?.getAsFile();
      if (!file) return; // text and other pastes are the text box's
      e.preventDefault();
      void offerRef.current(file, true);
    };
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onDragOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      // A dropped file never navigates the window (the shell's guard covers the rest).
      e.preventDefault();
      if (live.current.disabled || live.current.capturing) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      const file = files.find((f) => f.type.startsWith('image/')) ?? files.find((f) => f.type === '');
      if (!file) return;
      e.stopPropagation();
      void offerRef.current(file, true);
    };
    document.addEventListener('paste', onPaste);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('paste', onPaste);
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('drop', onDrop);
    };
  }, []);

  const attach = () => {
    if (!candidate) return;
    onAttach(candidate);
    setCandidate(null);
    setStatus('attached');
  };
  const remove = () => {
    if (candidate) setCandidate(null);
    else onRemove();
    setSecond(false);
    setStatus('removed');
  };

  const statusText = capturing
    ? t('requests.shot.choose')
    : status === 'ready'
      ? t('requests.shot.ready')
      : status === 'attached'
        ? t('requests.shot.attached')
        : status === 'removed'
          ? t('requests.shot.removed')
          : status === 'preparing'
            ? t('requests.shot.preparing')
            : status === 'busy'
              ? t('requests.shot.busy')
              : '';

  return (
    <div className="ws-shot" data-testid="screenshot-picker">
      <p className="ws-sr-only" role="status">
        {statusText}
      </p>
      {shown && url ? (
        <div className="ws-shot-preview">
          <img className="ws-shot-image" src={url} alt={t('requests.shot.previewAlt')} />
          <div className="ws-shot-side">
            {candidate && <p className="ws-shot-review">{t('requests.shot.review')}</p>}
            <p className="ws-shot-who">
              {partner ? t('requests.shot.who', { partnerName: partner }) : t('requests.shot.whoGeneric')}
            </p>
            <div className="ws-shot-actions">
              {candidate && (
                <button
                  ref={attachButton}
                  type="button"
                  className="ws-button-primary"
                  onClick={attach}
                  disabled={disabled}
                >
                  {t('requests.shot.attach')}
                </button>
              )}
              <button type="button" className="ws-button-ghost" onClick={remove} disabled={disabled}>
                {t('requests.shot.remove')}
              </button>
            </div>
            {second && <p className="ws-shot-note">{t('requests.shot.onlyOne')}</p>}
          </div>
        </div>
      ) : (
        <div className="ws-shot-empty">
          <button
            ref={fileButton}
            type="button"
            className="ws-link ws-shot-add"
            onClick={() => input.current?.click()}
            disabled={disabled || status === 'preparing' || capturing}
          >
            {t('requests.shot.add')}
          </button>
          {canCapture && (
            <button
              ref={captureButton}
              type="button"
              className="ws-link ws-shot-capture"
              onClick={() => void capture()}
              disabled={disabled || status === 'preparing' || capturing}
            >
              {t('requests.shot.capture')}
            </button>
          )}
          <span className="ws-shot-hint" aria-hidden={capturing || status === 'busy' || undefined}>
            {capturing ? t('requests.shot.choose') : status === 'busy' ? t('requests.shot.busy') : t('requests.shot.hint')}
          </span>
        </div>
      )}
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void offer(file, false);
        }}
      />
      {captureFailed && (
        <p className="ws-request-error" role="alert">
          {t('requests.shot.error.capture_failed')}
        </p>
      )}
      {error && (
        <p className="ws-request-error" role="alert">
          {t(`requests.shot.error.${error === 'not_image' ? 'unsupported_type' : error}`)}
        </p>
      )}
    </div>
  );
}
