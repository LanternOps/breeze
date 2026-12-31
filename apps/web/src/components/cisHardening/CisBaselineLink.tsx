import type { JSX, MouseEvent } from 'react';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../shared/list';
import { CIS_TABS } from './useCisList';

/** Hash prefix of the device list in the baseline's drawer. */
export const CIS_CHECK_DEVICES_PREFIX = 'devices';

/** What the drawer on the Baselines tab shows: a baseline, and in it the devices that fail one check. */
export interface OpenCisBaseline {
  baseline: string | null;
  check: string | null;
}

export function readOpenCisBaseline(hash: string): OpenCisBaseline {
  const { tab, params } = parseHashGrammar(hash, CIS_TABS);
  const baseline = tab === 'baselines' ? params.baseline?.[0] ?? null : null;
  return { baseline, check: baseline ? params.check?.[0] ?? null : null };
}

/** `hash` with another baseline or check open, or none. The list under the drawer keeps its search and page. */
export function writeOpenCisBaseline(hash: string, { baseline, check }: OpenCisBaseline): string {
  // The device list starts over with each check.
  const list = writeListHash(hash, EMPTY_LIST_HASH_STATE, { hashPrefix: CIS_CHECK_DEVICES_PREFIX, knownTabs: CIS_TABS });
  return writeHashKeys(list, { baseline: baseline ? [baseline] : null, check: check ? [check] : null }, CIS_TABS);
}

/** Opens a baseline, or goes to it from another tab. */
export function CisBaselineLink({ id, name }: { id: string; name: string }): JSX.Element {
  const keepList = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const { hash } = window.location;
    if (parseHashGrammar(hash, CIS_TABS).tab !== 'baselines') return;
    event.preventDefault();
    window.location.hash = writeOpenCisBaseline(hash, { baseline: id, check: null });
  };
  return (
    <HashLink
      hash={writeOpenCisBaseline('#baselines', { baseline: id, check: null })}
      onClick={keepList}
      className={`${ENTITY_LINK_CLASS} text-foreground`}
      data-testid={`cis-baseline-link-${id}`}
    >
      <span className="min-w-0 truncate">{name}</span>
    </HashLink>
  );
}
