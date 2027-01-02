import { useEffect, useState } from 'react';

/**
 * After a Retry the error gives way to "Loading…" until the answer is there.
 * The same error again is then a new text in its live region, and is read out.
 * A list that reads itself every few seconds does not come here: it would be
 * read out each time.
 */
export function useRetrying(loading: boolean) {
  const [asked, setAsked] = useState(false);
  useEffect(() => { if (!loading) setAsked(false); }, [loading]);
  return { retrying: asked && loading, startRetry: () => setAsked(true) };
}
