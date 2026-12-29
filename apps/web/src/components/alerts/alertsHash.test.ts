import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import {
  alertIdFromHash,
  encodeAlertsHash,
  foldSeverityParam,
  hashAcrossOrgSwitch,
  parseAlertsHash,
  withoutAlertId,
  withoutSite,
} from './alertsHash';

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ALERT_ID = '11111111-2222-4333-8444-555555555555';

const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const is = (field: string, value: unknown): FilterCondition => ({ field, operator: 'equals', value }) as FilterCondition;
const isIn = (field: string, value: string[]): FilterCondition => ({ field, operator: 'in', value });
const filters = (filter: FilterConditionGroup) => `filters=${encodeListFilter(filter)}`;
const none = { filter: null, search: '', unreadable: false, site: null };

describe('alerts hash: links from before the filter bar (#14888)', () => {
  it('translates status and severity', () => {
    expect(parseAlertsHash('#status=active&severity=critical,high')).toEqual({
      ...none,
      filter: and(is('status', 'active'), isIn('severity', ['critical', 'high'])),
    });
    expect(parseAlertsHash('#status=active&severity=medium').filter).toEqual(and(is('status', 'active'), is('severity', 'medium')));
    expect(parseAlertsHash('status=active,acknowledged').filter).toEqual(and(isIn('status', ['active', 'acknowledged'])));
  });

  it('translates both AI noise forms', () => {
    const hidden = and(is('aiNoise', false));
    expect(parseAlertsHash('#hideAiNoise=1').filter).toEqual(hidden);
    expect(parseAlertsHash('#hideAiNoise').filter).toEqual(hidden);
    expect(parseAlertsHash('#severity=high&hideAiNoise').filter).toEqual(and(is('severity', 'high'), is('aiNoise', false)));
    // Off narrows nothing, as before.
    expect(parseAlertsHash('#hideAiNoise=0')).toEqual(none);
  });

  it.each(['status=bogus', 'status=active,bogus', 'severity=nope', 'severity=critical,nope', 'hideAiNoise=maybe'])(
    'is unreadable, not ignored: %s',
    (hash) => {
      expect(parseAlertsHash(`#${hash}`)).toEqual({ ...none, unreadable: true });
      // Also beside keys that can be read: the rest alone would be a wider list.
      expect(parseAlertsHash(`#${hash}&site=${SITE_ID}`)).toEqual({ ...none, unreadable: true, site: SITE_ID });
    },
  );

  it('ignores an unknown key, and a key with no value', () => {
    expect(parseAlertsHash('severity=critical&x=1').filter).toEqual(and(is('severity', 'critical')));
    expect(parseAlertsHash('status=&severity=')).toEqual(none);
  });

  it('a choice named twice is one choice', () => {
    expect(parseAlertsHash('severity=high,high').filter).toEqual(and(is('severity', 'high')));
  });
});

describe('alerts hash: the query form', () => {
  const read = (param: string, hash = '') => parseAlertsHash(foldSeverityParam(param, hash));

  it('becomes a condition, in any letter case', () => {
    expect(read('high').filter).toEqual(and(is('severity', 'high')));
    expect(read('Critical,HIGH').filter).toEqual(and(isIn('severity', ['critical', 'high'])));
  });

  it('joins what the hash says, in the old keys and in the new one', () => {
    const both = and(is('status', 'active'), is('severity', 'high'));
    expect(read('high', '#status=active').filter).toEqual(both);
    expect(read('high', `#${filters(and(is('status', 'active')))}`).filter).toEqual(both);
  });

  it('gives way to a severity in the hash', () => {
    expect(read('high', '#severity=low').filter).toEqual(and(is('severity', 'low')));
    expect(foldSeverityParam('high', `#${filters(and(is('severity', 'low')))}`)).toBe(`#${filters(and(is('severity', 'low')))}`);
  });

  it('holds the list with a value nobody knows, whatever the hash says', () => {
    expect(read('bogus').unreadable).toBe(true);
    expect(read('bogus', '#status=active').unreadable).toBe(true);
    expect(read('bogus', `#${filters(and(is('status', 'active')))}&site=${SITE_ID}`)).toMatchObject({ unreadable: true, site: SITE_ID });
    expect(read('a&site=b').site).toBeNull();
  });

  it('leaves the hash alone when it names nothing, or when the hash cannot be read', () => {
    expect(foldSeverityParam('', '#status=active')).toBe('#status=active');
    expect(foldSeverityParam('high', '#filters=broken')).toBe('#filters=broken');
  });
});

describe('alerts hash: links built today', () => {
  it('builds the new keys', () => {
    expect(encodeAlertsHash({ status: ['active', 'acknowledged'], severity: ['critical'], site: SITE_ID })).toBe(
      `#${filters(and(isIn('status', ['active', 'acknowledged']), is('severity', 'critical')))}&site=${SITE_ID}`,
    );
    expect(encodeAlertsHash({})).toBe('');
  });

  it('means what the old form of the same link meant', () => {
    const state = { status: ['active', 'acknowledged'] as const, severity: ['high'] as const, site: SITE_ID };
    expect(parseAlertsHash(encodeAlertsHash(state))).toEqual(
      parseAlertsHash(`#status=active,acknowledged&severity=high&site=${SITE_ID}`),
    );
  });
});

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

  it('removing the site keeps every other key', () => {
    const rest = `${filters(and(is('severity', 'high')))}&q=disk`;
    expect(withoutSite(`#${rest}&site=${SITE_ID}`)).toBe(`#${rest}`);
    expect(withoutSite(`#site=${SITE_ID}`)).toBe('');
    // An empty key is one too: the resolver shows it as not found, and removing it must work.
    expect(withoutSite('#q=disk&site=')).toBe('#q=disk');
  });
});

describe('alerts hash: the alert to open', () => {
  it('is read with and without a filter beside it', () => {
    expect(alertIdFromHash(ALERT_ID)).toBe(ALERT_ID);
    expect(alertIdFromHash(`#${ALERT_ID}&${filters(and(is('status', 'active')))}`)).toBe(ALERT_ID);
    expect(alertIdFromHash(`#q=x&${ALERT_ID}`)).toBe(ALERT_ID);
    expect(alertIdFromHash(`#site=${ALERT_ID}`)).toBeNull();
    expect(alertIdFromHash('#not-an-id')).toBeNull();
  });

  it('leaves the filter when it is taken out', () => {
    const rest = filters(and(is('status', 'active')));
    expect(withoutAlertId(`#${ALERT_ID}&${rest}`)).toBe(`#${rest}`);
    expect(withoutAlertId(`#${ALERT_ID}`)).toBe('');
  });
});

describe('alerts hash: what an organization switch keeps', () => {
  const GROUP = is('device.groupId', ALERT_ID);

  it('keeps the alert conditions and the site, and drops deviceId, device and group conditions', () => {
    const filter = and(is('status', 'active'), is('deviceId', ALERT_ID), GROUP, { operator: 'OR', conditions: [is('device.osType', 'linux'), GROUP] });
    expect(parseAlertsHash(hashAcrossOrgSwitch(`#${filters(filter)}&q=disk&site=${SITE_ID}`)!)).toEqual({
      ...none,
      filter: and(is('status', 'active')),
      site: SITE_ID,
    });
  });

  it('drops the organization of the alert: the one that is chosen next is another', () => {
    const filter = and(is('status', 'active'), is('orgId', SITE_ID));
    expect(parseAlertsHash(hashAcrossOrgSwitch(`#${filters(filter)}`)!).filter).toEqual(and(is('status', 'active')));
    expect(hashAcrossOrgSwitch(`#${filters(and(is('orgId', SITE_ID)))}`)).toBeNull();
  });

  it('keeps nothing when only device conditions, a search or an alert were there', () => {
    expect(hashAcrossOrgSwitch(`#${filters(and(GROUP))}`)).toBeNull();
    expect(hashAcrossOrgSwitch(`#${ALERT_ID}&q=disk`)).toBeNull();
    expect(hashAcrossOrgSwitch('')).toBeNull();
  });

  it('keeps a filter that cannot be read or taken apart, so the list goes on holding', () => {
    expect(hashAcrossOrgSwitch('#filters=broken')).toBe('filters=broken');
    expect(parseAlertsHash(hashAcrossOrgSwitch('#status=bogus')!).unreadable).toBe(true);
    const mixed: FilterConditionGroup = { operator: 'OR', conditions: [is('status', 'active'), GROUP] };
    expect(parseAlertsHash(hashAcrossOrgSwitch(`#${filters(mixed)}`)!).filter).not.toBeNull();
  });

  it('reads the old keys too', () => {
    expect(parseAlertsHash(hashAcrossOrgSwitch(`#status=active&site=${SITE_ID}`)!)).toEqual({
      ...none,
      filter: and(is('status', 'active')),
      site: SITE_ID,
    });
  });
});
