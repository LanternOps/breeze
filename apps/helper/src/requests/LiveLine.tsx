import { useEffect, useState, type ReactNode } from 'react';

import { useT } from '../i18n/uiContext';
import { liveName } from './requestsStore';

/*
 * The line above the reply box while a technician is here live, and after
 * they leave (#13240 W08, Task 36). It sits in a polite live region that is
 * mounted empty and filled after mount, so it is announced once per change
 * (a poll that brings the same state changes no text), including when the
 * thread opens with someone already here. The name is text from the server:
 * rendered as a text node, isolated for bidi in <bdi>, and capped in CSS.
 */

type Line = { kind: 'here' | 'left'; name: string } | null;

/** Stands in for the name in the translated sentence, so the name can be its own element. */
const SLOT = '';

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

export function LiveLine({ live, closed }: { live: { name: string } | null; closed: boolean }) {
  const t = useT();
  const name = liveName(live);
  const [line, setLine] = useState<Line>(null);

  // `here` while someone is live; `left` once they go, until the thread
  // closes (this view is keyed by request) or a new live session starts.
  useEffect(() => {
    setLine((prev) => {
      if (name) return prev?.kind === 'here' && prev.name === name ? prev : { kind: 'here', name };
      return prev?.kind === 'here' ? { kind: 'left', name: prev.name } : prev;
    });
  }, [name]);

  return (
    <div className="ws-request-live" role="status" aria-live="polite" data-testid="request-live">
      {line?.kind === 'here' && (
        <p className="ws-request-live-line" key={`here:${line.name}`}>
          <span className="ws-request-live-dot" aria-hidden="true">
            ●
          </span>{' '}
          {withName(t('requests.live.here', { name: SLOT }), line.name)}
        </p>
      )}
      {line?.kind === 'left' && (
        <p className="ws-request-live-line ws-request-live-left" key={`left:${line.name}`}>
          {withName(t(closed ? 'requests.live.leftClosed' : 'requests.live.left', { name: SLOT }), line.name)}
        </p>
      )}
    </div>
  );
}
