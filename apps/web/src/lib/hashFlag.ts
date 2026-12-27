import { writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';

/**
 * Write one on/off state of a page as `<key>=1`, beside the other parts of the hash.
 * On is a step that Back leaves; off takes the key away without a step and without
 * a bare `#`. The caller sets its own state: `replaceUrl` fires no `hashchange`.
 */
export function writeHashFlag(key: string, on: boolean): void {
  const { pathname, search, hash } = window.location;
  const next = writeHashKeys(hash, { [key]: on ? ['1'] : null }, []);
  if (on) window.location.hash = next;
  else replaceUrl(`${pathname}${search}${next}`);
}
