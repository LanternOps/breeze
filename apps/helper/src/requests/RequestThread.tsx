import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { useT, useUiContext } from '../i18n/uiContext';
import { MessageMarkdown } from '../lib/messageMarkdown';
import { usePartnerName } from '../shell/identity';
import { trayOsFor } from '../welcome/TrayHint';
import { focusLost } from './focusLost';
import { useFollowScroll } from './followScroll';
import { LiveLine } from './LiveLine';
import { RequestError } from './RequestError';
import { REQUEST_TEXT_MAX, threadEnded, useRequestsStore, type RequestMessage } from './requestsStore';
import { ScreenshotPicker } from './ScreenshotPicker';
import { MessageShots, ShotNotMoved, ShotProblem, ShotRetry, useWaitUntil } from './ThreadScreenshots';
import { stateClass, stateLabelKey } from './stateLabel';
import { useThreadPoll } from './threadPoll';
import { onWindowShown, windowFocused } from './windowShowing';
import './requests.css';

/** "10:09" today, else "7 Dec, 10:09", in the session locale. */
export function formatWhen(iso: string, locale: string, now: Date = new Date()): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return '';
  const sameDay = when.toDateString() === now.toDateString();
  const options: Intl.DateTimeFormatOptions = sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' };
  try {
    return new Intl.DateTimeFormat(locale, options).format(when);
  } catch {
    return new Intl.DateTimeFormat('en', options).format(when);
  }
}

const onMac = () => trayOsFor(navigator.platform ?? '', navigator.userAgent ?? '') === 'macos';

const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/**
 * One request's conversation (spec §3.5, right). The person's own text is
 * plain text; staff replies go through the anti-phishing markdown renderer
 * (`MessageMarkdown`, on `safeMarkdown`), never as HTML, and links leave
 * through its opener only. While this view is mounted in a visible page it
 * asks the store to acknowledge the activity sequence it displayed; the store
 * also checks that the native window is showing at that moment. When the
 * window is shown again the check runs again.
 */
export function RequestThread({ id }: { id: string }) {
  const t = useT();
  const { locale } = useUiContext();
  const partner = usePartnerName();
  const thread = useRequestsStore((s) => (s.thread?.request.id === id ? s.thread : null));
  const loadingThread = useRequestsStore((s) => s.threadLoading);
  const threadError = useRequestsStore((s) => s.threadError);
  const stale = useRequestsStore((s) => s.threadStale);
  const onScreen = useRequestsStore((s) => s.threadOnScreen);
  const { setThreadOnScreen, markRead, open } = useRequestsStore.getState();
  const [visible, setVisible] = useState(isVisible);
  // Bumped when the native window is shown again, to re-run the read check.
  const [shownTick, setShownTick] = useState(0);
  // Fresh while on screen: every 3 s while a technician is here, else 20 s (W08).
  // A thread that has ended is not asked for again until an answer opens it up.
  const ended = threadEnded(threadError) ? threadError : null;
  useThreadPoll(id, !!ended);
  const follow = useFollowScroll(thread?.messages[thread.messages.length - 1]?.id ?? null);

  // On screen = this view is mounted and the page is visible (the store adds
  // the native window check when it acknowledges).
  useEffect(() => {
    const update = () => setVisible(isVisible());
    document.addEventListener('visibilitychange', update);
    const stop = onWindowShown(() => setShownTick((n) => n + 1));
    return () => {
      document.removeEventListener('visibilitychange', update);
      stop();
    };
  }, []);
  useEffect(() => {
    setThreadOnScreen(visible);
    return () => setThreadOnScreen(false);
  }, [visible, setThreadOnScreen]);

  const shownId = thread?.request.id;
  const shownSeq = thread?.request.activitySeq;
  const unread = thread?.request.unread ?? false;
  // Marked read while the window is in front; a thread that updates behind
  // another window is marked read when the person brings this one forward.
  useEffect(() => {
    if (!(onScreen && shownId && shownSeq && unread)) return;
    void windowFocused().then((front) => (front ? markRead(shownId, shownSeq) : undefined));
  }, [onScreen, shownId, shownSeq, unread, markRead, shownTick]);

  // When a thread arrives and focus is nowhere useful (the list it came from
  // is hidden on a narrow window, or the page body), move it to the title.
  // The same when it ends, which can take the reply box away.
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!shownId) return;
    if (focusLost()) title.current?.focus({ preventScroll: true });
  }, [shownId, ended]);

  if (!thread) {
    return (
      <div className="ws-request-thread-empty">
        {loadingThread ? (
          <p role="status">{t('shell.loading')}</p>
        ) : ended ? (
          <>
            <RequestError kind={ended} />
            {ended === 'unavailable' && (
              <button type="button" className="ws-link" onClick={() => void open(id)}>
                {t('requests.error.retry')}
              </button>
            )}
            <BackToList />
          </>
        ) : threadError ? (
          <>
            <p role="alert">{t('requests.thread.loadFailed')}</p>
            <button type="button" className="ws-link" onClick={() => void open(id)}>
              {t('requests.error.retry')}
            </button>
          </>
        ) : null}
      </div>
    );
  }

  const { request, messages } = thread;
  const [opening, ...rest] = messages;

  return (
    <section className="ws-request-thread" aria-labelledby={`thread-${request.id}`}>
      <header className="ws-request-thread-head">
        <h2
          id={`thread-${request.id}`}
          ref={title}
          className="ws-request-thread-title"
          tabIndex={-1}
          dir="auto"
          title={request.subject}
        >
          {request.subject}
        </h2>
        <span className={stateClass(request.state)}>{t(stateLabelKey(request.state))}</span>
      </header>
      <div
        className="ws-request-log"
        role="log"
        aria-label={request.subject}
        data-testid="request-thread"
        ref={follow.ref}
        onScroll={follow.onScroll}
      >
        {opening && (
          <>
            <p className="ws-request-sys">
              {request.startedBy
                ? t('requests.thread.startedBy', {
                    name: request.startedBy.name.trim() || t('requests.thread.staffUnnamed'),
                    time: formatWhen(opening.createdAt, locale),
                    number: request.number,
                  })
                : t('requests.thread.sent', { time: formatWhen(opening.createdAt, locale), number: request.number })}
            </p>
            <Message message={opening} partner={partner} locale={locale} requestId={request.id} />
          </>
        )}
        {thread.truncated && <p className="ws-request-sys">{t('requests.thread.truncated')}</p>}
        {rest.map((m) => (
          <Message key={m.id} message={m} partner={partner} locale={locale} requestId={request.id} />
        ))}
        {threadError === 'moved' && <RequestError kind="moved" />}
        <ShotRetry id={request.id} ended={!!ended} />
      </div>
      {follow.cue && (
        <button
          type="button"
          className="ws-request-new-message"
          onClick={(e) => {
            // The cue goes away: keep a keyboard user in the reply box rather than on the page.
            const reply = e.currentTarget.closest('section')?.querySelector<HTMLElement>('textarea');
            const hadFocus = document.activeElement === e.currentTarget;
            follow.toBottom();
            if (hadFocus) reply?.focus({ preventScroll: true });
          }}
        >
          {t('requests.thread.newMessage')}
        </button>
      )}
      {ended ? (
        <div className="ws-request-ended">
          <RequestError kind={ended} />
          <BackToList />
        </div>
      ) : (
        <LiveLine live={thread.live ?? null} closed={request.state === 'done'} lost={stale} />
      )}
      <ReplySent id={request.id} />
      <ShotNotMoved id={request.id} />
      <ReplyBox id={request.id} ended={!!ended} />
    </section>
  );
}

/**
 * "Your reply was sent.", when the refresh after it did not bring it. A live
 * region of its own, so a change of the line above does not read it out again.
 */
function ReplySent({ id }: { id: string }) {
  const t = useT();
  const unseen = useRequestsStore((s) => s.repliesUnseen[id] === 'unseen');
  return (
    <div role="status" data-testid="request-reply-sent">
      {unseen && <p className="ws-request-live-line">{t('requests.thread.replySent')}</p>}
    </div>
  );
}

/** The way out of a request that is no longer there; the list is asked for again, as it may still name it. */
function BackToList() {
  const t = useT();
  const { show, load } = useRequestsStore.getState();
  return (
    <button
      type="button"
      className="ws-link"
      onClick={() => {
        show({ kind: 'list' });
        void load();
      }}
    >
      {t('requests.thread.backToList')}
    </button>
  );
}

/**
 * One message. Screenshots download through the request on screen
 * (`requestId`), which after a closed-request reply is the new head.
 */
function Message({
  message,
  partner,
  locale,
  requestId,
}: {
  message: RequestMessage;
  partner: string | null;
  locale: string;
  requestId: string;
}) {
  const t = useT();
  const time = formatWhen(message.createdAt, locale);
  const shots = <MessageShots requestId={requestId} attachments={message.attachments ?? []} />;
  if (message.from === 'you') {
    return (
      <div className="ws-request-msg ws-request-msg-you">
        <span className="ws-sr-only">{t('requests.thread.you', { time })}</span>
        {message.body && (
          <p className="ws-request-msg-plain" dir="auto">
            {message.body}
          </p>
        )}
        {shots}
      </div>
    );
  }
  const name = message.authorName || t('requests.thread.staffUnnamed');
  return (
    <div className="ws-request-msg ws-request-msg-staff">
      <p className="ws-request-msg-meta">
        {partner && message.authorName
          ? t('requests.thread.staff', { name, partnerName: partner, time })
          : t('requests.thread.staffGeneric', { name, time })}
      </p>
      {message.body && (
        <div dir="auto">
          <MessageMarkdown body={message.body} maxLength={REQUEST_TEXT_MAX} />
        </div>
      )}
      {shots}
    </div>
  );
}

/**
 * The reply box. Its draft (text and nonce) is the store's, per request, and
 * survives a failed send. Enter adds a line; Ctrl+Enter or Cmd+Enter sends,
 * and a line under the box says so; Tab leaves the box as usual. On a request
 * that has ended, what was typed stays to be read and copied, and nothing
 * can be sent; with nothing typed there is no box.
 */
function ReplyBox({ id, ended }: { id: string; ended: boolean }) {
  const t = useT();
  const fieldId = useId();
  const partner = usePartnerName();
  const draft = useRequestsStore((s) => s.replyDrafts[id]);
  const replying = useRequestsStore((s) => s.replyState[id]?.replying ?? false);
  const error = useRequestsStore((s) => s.replyState[id]?.error ?? null);
  const shot = useRequestsStore((s) => s.shots[id]);
  const { setReplyDraft, reply, setShot } = useRequestsStore.getState();
  const body = draft?.body ?? '';
  // A follow-up screenshot from the send form has its own line in the log.
  const own = shot && !shot.followUp ? shot : null;
  const waiting = useWaitUntil(own?.retryAt ?? null);
  const ready = !ended && (!!body.trim() || !!own) && !replying && !own?.busy && !waiting;

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ready) void reply(id);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit();
  };

  if (ended && !body && !own) return null;
  return (
    <form className="ws-request-reply" onSubmit={submit} data-testid="request-reply">
      {/* That the request has ended is already said above. */}
      <RequestError kind={ended && threadEnded(error) ? null : error} />
      {draft?.earlierSent && (
        <p className="ws-request-sys" role="status">
          {t('requests.thread.earlierSent')}
        </p>
      )}
      {own && <ShotProblem shot={own} />}
      <label htmlFor={fieldId} className="ws-sr-only">
        {t('requests.thread.replyLabel')}
      </label>
      <div className="ws-request-reply-row">
        <textarea
          id={fieldId}
          className="ws-request-input ws-request-reply-input"
          rows={2}
          dir="auto"
          maxLength={REQUEST_TEXT_MAX}
          value={body}
          readOnly={ended}
          aria-describedby={ended ? undefined : `${fieldId}-keys`}
          placeholder={
            partner
              ? t('requests.thread.replyPlaceholder', { partnerName: partner })
              : t('requests.thread.replyPlaceholderGeneric')
          }
          onChange={(e) => setReplyDraft(id, e.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="ws-button-primary" disabled={!ready} aria-busy={replying || undefined}>
          {t('requests.thread.send')}
        </button>
      </div>
      {!ended && (
        <p id={`${fieldId}-keys`} className="ws-request-hint">
          {t(onMac() ? 'requests.thread.keysMac' : 'requests.thread.keys')}
        </p>
      )}
      {!shot?.followUp && (!ended || own) && (
        // Keyed by request: a capture still open when another request is
        // shown never lands in that request's reply (#13495).
        <ScreenshotPicker
          key={id}
          attached={own?.image ?? null}
          onAttach={(image) => setShot(id, image)}
          onRemove={() => setShot(id, null)}
          disabled={ended || replying || !!own?.busy}
        />
      )}
    </form>
  );
}
