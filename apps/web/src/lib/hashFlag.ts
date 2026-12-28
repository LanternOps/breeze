import { writeHashKeys } from './hashParams';
import { replaceUrl } from './replaceUrl';

/**
 * Write one on/off state of a page as `<key>=1`, beside the other parts of the hash.
 * It adds no step to the history, so Back leaves the page as before and never closes
 * an editor under text that is being typed. The caller sets its own state:
 * `replaceUrl` fires no `hashchange`.
 */
export function writeHashFlag(key: string, on: boolean): void {
  const { pathname, search, hash } = window.location;
  const next = writeHashKeys(hash, { [key]: on ? ['1'] : null }, []);
  replaceUrl(`${pathname}${search}${next}`);
}
