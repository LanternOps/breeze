import { useEffect, useState, type ReactNode } from 'react';

import { useT } from '../i18n/uiContext';
import { isLive, liveName } from './requestsStore';

/*
 * The line above the reply box while a technician is here live, and after
 * they leave (#13240 W08, Task 36). It sits in a polite live region that is
 * mounted empty and filled after mount, so it is announced once per change
 * (a poll that brings the same state changes no text), including when the
 * thread opens with someone already here. The name is text from the server:
 * rendered as a text node, isolated for bidi in <bdi>, and capped in CSS.
 *
 * While the thread cannot be refreshed (`lost`) nobody can be said to be here
 * or gone: the region says that instead, and the line comes back after it.
 */

/** `name` null: a technician with no name to show (the generic wording). */
type Line = { kind: 'here' | 'left'; name: string | null } | null;

/** Stands in for the name in the translated sentence, so the name can be its own element. */
const SLOT = '\uE000';

function withName(text: string, name: string): ReactNode {
  const at = text.indexOf(SLOT);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <bdi className="ws-request-live-name" title={name}>
        {name}
      </bdi>
      {text.slice(at + SLOT.length)}
    </>
  );
}

export function LiveLine({ live, closed, lost }: { live: { name: string } | null; closed: boolean; lost: boolean }) {
  const t = useT();
  const present = isLive(live);
  const name = liveName(live);
  const [line, setLine] = useState<Line>(null);
  // Filled after mount like the line, so it is announced on a thread reopened while lost too.
  const [sayLost, setSayLost] = useState(false);
  useEffect(() => setSayLost(lost), [lost]);

  // `here` while someone is live; `left` once they go, until the thread
  // closes (this view is keyed by request) or a new live session starts. A
  // change between named and unnamed (or to another name) is a new line.
  useEffect(() => {
    setLine((prev) => {
      if (present) return prev?.kind === 'here' && prev.name === name ? prev : { kind: 'here', name };
      return prev?.kind === 'here' ? { kind: 'left', name: prev.name } : prev;
    });
  }, [present, name]);

  const here = () =>
    line?.name
      ? withName(t('requests.live.here', { name: SLOT }), line.name)
      : t('requests.live.hereGeneric');
  const left = () => {
    if (line?.name) return withName(t(closed ? 'requests.live.leftClosed' : 'requests.live.left', { name: SLOT }), line.name);
    return t(closed ? 'requests.live.leftClosedGeneric' : 'requests.live.leftGeneric');
  };

  return (
    <div className="ws-request-live" role="status" aria-live="polite" data-testid="request-live">
      {lost && sayLost && <p className="ws-request-live-line">{t('requests.live.lost')}</p>}
      {!lost && line?.kind === 'here' && (
        <p className="ws-request-live-line" key={`here:${line.name ?? ''}:${line.name === null}`}>
          <span className="ws-request-live-dot" aria-hidden="true">
            ●
          </span>{' '}
          {here()}
        </p>
      )}
      {!lost && line?.kind === 'left' && (
        <p className="ws-request-live-line ws-request-live-left" key={`left:${line.name ?? ''}:${line.name === null}`}>
          {left()}
        </p>
      )}
    </div>
  );
}
