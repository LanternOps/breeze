import { describe, expect, it } from 'vitest';
import { SNMP_COLLECTION_STATES, type SnmpCollectionState } from '../types/networkAssetList';
import { SNMP_ATTENTION_STATES, networkAssetMonitoring, snmpCollectionState } from './snmpCollection';

const POLLED = '2026-12-01T10:00:00.000Z';
type Snmp = NonNullable<Parameters<typeof snmpCollectionState>[0]>;
const snmp = (over: Partial<Snmp> = {}): Snmp => ({ isActive: true, lastPolledAt: POLLED, lastStatus: 'online', ...over });

describe('snmpCollectionState', () => {
  // The rule of the Monitoring page (`collectionStateOf` in MonitoringAssetsDashboard.tsx).
  const cases: Array<[string, Snmp | null, SnmpCollectionState]> = [
    ['no enrollment', null, 'not_configured'],
    ['inactive', snmp({ isActive: false }), 'paused'],
    ['inactive, whatever the last status', snmp({ isActive: false, lastStatus: 'no_template' }), 'paused'],
    ['no template', snmp({ lastStatus: 'no_template' }), 'no_template'],
    ['no template, never polled', snmp({ lastStatus: 'no_template', lastPolledAt: null }), 'no_template'],
    ['no agent at the site', snmp({ lastStatus: 'no_agent_in_site' }), 'no_agent'],
    ['no agent at the site, never polled', snmp({ lastStatus: 'no_agent_in_site', lastPolledAt: null }), 'no_agent'],
    ['never polled', snmp({ lastStatus: null, lastPolledAt: null }), 'never_polled'],
    ['online without a poll', snmp({ lastPolledAt: null }), 'never_polled'],
    ['an unknown status without a poll', snmp({ lastStatus: 'other', lastPolledAt: null }), 'never_polled'],
    ['polled, online', snmp(), 'collecting'],
    ['a warning after an earlier poll', snmp({ lastStatus: 'warning' }), 'partial'],
    ['a warning and never a value', snmp({ lastStatus: 'warning', lastPolledAt: null }), 'failing'],
    ...['offline', 'asset_missing', 'asset_no_site'].flatMap((lastStatus): Array<[string, Snmp, SnmpCollectionState]> => [
      [`${lastStatus} after an earlier poll`, snmp({ lastStatus }), 'failing'],
      [`${lastStatus}, never polled`, snmp({ lastStatus, lastPolledAt: null }), 'failing'],
    ]),
    ['polled, with a status this version does not know', snmp({ lastStatus: 'other' }), 'failing'],
    ['polled, without a status', snmp({ lastStatus: null }), 'failing'],
  ];

  it.each(cases)('%s', (_name, input, state) => {
    expect(snmpCollectionState(input)).toBe(state);
  });

  it('reads the poll time as a Date too', () => {
    expect(snmpCollectionState(snmp({ lastStatus: 'warning', lastPolledAt: new Date(POLLED) }))).toBe('partial');
  });

  it('has a case for every state', () => {
    expect(new Set(cases.map(([, , state]) => state))).toEqual(new Set(SNMP_COLLECTION_STATES));
  });
});

it('SNMP_ATTENTION_STATES are the four of the tile, in the sort order', () => {
  expect(SNMP_ATTENTION_STATES).toEqual(['failing', 'no_agent', 'no_template', 'partial']);
  expect(SNMP_COLLECTION_STATES.slice(0, 4)).toEqual(SNMP_ATTENTION_STATES);
});

describe('networkAssetMonitoring', () => {
  it.each([
    ['SNMP active', { snmpActive: true, checksTotal: 0, checksActive: 0 }, 'active'],
    ['one active check', { snmpActive: null, checksTotal: 2, checksActive: 1 }, 'active'],
    ['SNMP paused, one active check', { snmpActive: false, checksTotal: 1, checksActive: 1 }, 'active'],
    ['SNMP active, checks paused', { snmpActive: true, checksTotal: 2, checksActive: 0 }, 'active'],
    ['only SNMP, paused', { snmpActive: false, checksTotal: 0, checksActive: 0 }, 'paused'],
    ['only checks, paused', { snmpActive: null, checksTotal: 2, checksActive: 0 }, 'paused'],
    ['both paused', { snmpActive: false, checksTotal: 1, checksActive: 0 }, 'paused'],
    ['nothing', { snmpActive: null, checksTotal: 0, checksActive: 0 }, 'none'],
  ] as const)('%s', (_name, input, state) => {
    expect(networkAssetMonitoring(input)).toBe(state);
  });
});
