import { describe, expect, it } from 'vitest';
import { encodeAlertsHash, mergeAlertsHash, parseAlertsHash } from './alertsHash';

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('alerts hash: site key (#14520)', () => {
  it('parses site', () => {
    expect(parseAlertsHash(`site=${SITE_ID}`).site).toBe(SITE_ID);
    expect(parseAlertsHash(`#status=active&site=${SITE_ID}`).site).toBe(SITE_ID);
  });

  it('reads no site when the hash names none', () => {
    expect(parseAlertsHash('status=active').site).toBeNull();
    expect(parseAlertsHash('').site).toBeNull();
  });

  it('keeps a malformed site key as written so the resolver can refuse it', () => {
    // Never dropped in favour of the unfiltered list: the resolver shows "not found".
    expect(parseAlertsHash('site=not-a-uuid').site).toBe('not-a-uuid');
    expect(parseAlertsHash('site=a,b').site).toBe('a,b');
    expect(parseAlertsHash('status=active&site=').site).toBe('');
  });

  it('parses status=active,acknowledged as two statuses', () => {
    expect(parseAlertsHash(`status=active,acknowledged&site=${SITE_ID}`).status).toEqual(['active', 'acknowledged']);
  });

  it('writes site after status and round-trips', () => {
    const hash = encodeAlertsHash({ status: ['active', 'acknowledged'], site: SITE_ID });
    expect(hash).toBe(`#status=active,acknowledged&site=${SITE_ID}`);
    expect(parseAlertsHash(hash)).toEqual({
      status: ['active', 'acknowledged'],
      severity: [],
      hideAiNoise: false,
      site: SITE_ID,
    });
  });

  it('removing the site keeps every other key', () => {
    expect(mergeAlertsHash(`#status=active,acknowledged&severity=high&site=${SITE_ID}`, { site: null })).toBe(
      '#status=active,acknowledged&severity=high',
    );
  });

  it('a severity write keeps the site', () => {
    expect(parseAlertsHash(mergeAlertsHash(`#site=${SITE_ID}`, { severity: ['critical'] })).site).toBe(SITE_ID);
  });
});
