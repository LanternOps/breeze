import { useEffect } from 'react';
import { onRequestWorked } from './api';
import { SIGN_IN_SENTENCES } from './messages';

/** Takes "You were signed out" or "There was no connection" away once a request works again;
 *  any other sentence stays. `setText` has to be a state setter. */
export function useSignedOutGone(setText: (change: (text: string | null) => string | null) => void): void {
  useEffect(
    () => onRequestWorked(() => setText((text) => (text && SIGN_IN_SENTENCES.includes(text) ? null : text))),
    [setText],
  );
}
