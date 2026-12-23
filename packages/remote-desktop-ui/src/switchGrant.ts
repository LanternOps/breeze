import { ViewerTextError } from './strings/viewerText';

/**
 * #14990: a transport switch asks for the new session first and keeps the old
 * one until it is granted. This bounds that request, so an answer that never
 * comes cannot leave the viewer in "Switching to…".
 *
 * A grant that arrives after the limit goes to `release`: nobody else would
 * end the session it brings.
 */
export function grantWithin<T>(request: Promise<T>, limitMs: number, release: (grant: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new ViewerTextError((s) => s.switchNoAnswer));
    }, limitMs);
    request.then(
      (grant) => {
        clearTimeout(timer);
        if (late) release(grant);
        else resolve(grant);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
