import { WHEREVER_ASKED } from './knownRefusedReads';
import type { KnownRead } from './knownRefusedReads';
import type { Look } from './look';
import type { Way } from './refusingServer';

/** Technical text that no person should read. */
const TECHNICAL = ['Unexpected token', 'timed out after', 'Request failed (', 'undefined', '[object'] as const;

/** What is wrong with a page whose read was refused. `silent`: nothing on it changed, so nobody knows. */
export type Fault = 'loads for ever' | 'blank' | 'silent' | (typeof TECHNICAL)[number];
export type Found = { read: string; fault: Fault; detail: string };

/** `whole`: the same page when every read was answered. */
export function judge(read: string, whole: Look, after: Look): Found[] {
  const found: Found[] = [];
  if (after.loads) found.push({ read, fault: 'loads for ever', detail: `a loading sign is left: ${after.loads}` });
  if (!after.content) found.push({ read, fault: 'blank', detail: 'the page is blank' });
  const lines = after.says.split('\n');
  for (const text of TECHNICAL) {
    const line = lines.find((each) => each.includes(text));
    if (line !== undefined) found.push({ read, fault: text, detail: `a person can read "${line}"` });
  }
  if (after.says === whole.says) found.push({ read, fault: 'silent', detail: 'nothing on the page changed, so nobody knows that it failed' });
  return found;
}

/**
 * The list is exact: `fresh` is not in it, and `gone` has to leave it. Both are sentences for the person who reads the log.
 * `asked` are the reads that were refused one after the other.
 */
export function compare(path: string, way: Way, asked: readonly string[], found: readonly Found[], list: readonly KnownRead[]): { fresh: string[]; gone: string[] } {
  const known = list.filter(({ read, on, ways }) => ways.includes(way) && (on === WHEREVER_ASKED ? asked.includes(read) : on.includes(path)));
  const isSame = (each: Found, entry: KnownRead) => each.read === entry.read && each.fault === entry.fault;
  return {
    fresh: found.filter((each) => !known.some((entry) => isSame(each, entry))).map(({ read, detail }) => `${path}, when ${read} is refused (${way}): ${detail}`),
    gone: known.filter((entry) => !found.some((each) => isSame(each, entry))).map(({ read, fault }) => `${path}, ${read} (${way}): "${fault}"${asked.includes(read) ? '' : ', and the page does not ask for it any more'}`),
  };
}
