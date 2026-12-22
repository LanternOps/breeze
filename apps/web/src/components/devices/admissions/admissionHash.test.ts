import { afterEach, describe, expect, it } from 'vitest';
import { parseListHash } from '../../shared/list/useListHashState';

const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
import { referencedGroupId } from '../deviceGroupMenuData';
import { readAdmissionStateFromHash, reviewListHref, writeAdmissionStateToHash } from './admissionHash';

const GROUP = '11111111-1111-4111-8111-111111111111';

describe('admissionHash', () => {
  afterEach(() => { window.location.hash = ''; });

  it('reviewListHref opens the Devices list on the group and the admission state', () => {
    const href = reviewListHref(GROUP, 'proposed');
    expect(href.startsWith('/devices#filters=')).toBe(true);
    const hash = href.slice('/devices'.length);
    expect(referencedGroupId(decodeFilterFromHash(hash))).toBe(GROUP);
    expect(readAdmissionStateFromHash(hash)).toBe('proposed');
  });

  it('reviewListHref without a state opens the group only', () => {
    const hash = reviewListHref(GROUP).slice('/devices'.length);
    expect(referencedGroupId(decodeFilterFromHash(hash))).toBe(GROUP);
    expect(readAdmissionStateFromHash(hash)).toBeNull();
  });

  it('reads only known admission states', () => {
    expect(readAdmissionStateFromHash('#admission=removal_proposed')).toBe('removal_proposed');
    expect(readAdmissionStateFromHash('#admission=bogus')).toBeNull();
    expect(readAdmissionStateFromHash('')).toBeNull();
  });

  it('writes the state beside other hash parts and removes it on null', () => {
    window.location.hash = '#filtersV2=abc&sort=name';
    writeAdmissionStateToHash('dismissed');
    expect(window.location.hash).toBe('#filtersV2=abc&sort=name&admission=dismissed');
    writeAdmissionStateToHash('admitted');
    expect(window.location.hash).toBe('#filtersV2=abc&sort=name&admission=admitted');
    writeAdmissionStateToHash(null);
    expect(window.location.hash).toBe('#filtersV2=abc&sort=name');
  });
});
