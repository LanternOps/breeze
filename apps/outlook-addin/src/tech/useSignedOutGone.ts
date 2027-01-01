import { useEffect } from 'react';
import { onRequestWorked } from './api';
import { SIGNED_OUT } from './messages';

/** Takes the "You were signed out" sentence away once a request works again;
 *  any other sentence stays. `setText` has to be a state setter. */
export function useSignedOutGone(setText: (change: (text: string | null) => string | null) => void): void {
  useEffect(
    () => onRequestWorked(() => setText((text) => (text === SIGNED_OUT ? null : text))),
    [setText],
  );
}
