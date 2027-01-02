import { describe, expect, it } from 'vitest';
import { EDR_DETECTION_STATUSES, EDR_SEVERITIES } from './edr';
import {
  DEFAULT_FINDING_STATES,
  FINDING_INCIDENT_SOURCE_TYPE,
  FINDING_KINDS,
  FINDING_SEVERITIES,
  FINDING_SEVERITY_RANK,
  FINDING_STATES,
  FINDING_STATUS_TO_STATE,
  findingKey,
  findingStateOf,
  parseFindingKey,
  type FindingDetailAnswer,
  type FindingKind,
  type FindingListAnswer,
  type FindingRow,
  type FindingState,
  type IncidentFindingLink,
} from './securityFindings';

/** Every word that a source stores in its `status` column, one line per word. */
const STORED_WORDS: ReadonlyArray<[FindingKind, string, FindingState]> = [
  // threat_status enum (security_threats.status)
  ['breeze', 'detected', 'open'],
  ['breeze', 'failed', 'open'],
  ['breeze', 'quarantined', 'contained'],
  ['breeze', 'removed', 'closed'],
  ['breeze', 'allowed', 'closed'],
  // normalizeThreatStatus (s1_threats.status)
  ['s1', 'active', 'open'],
  ['s1', 'in_progress', 'in_progress'],
  ['s1', 'quarantined', 'contained'],
  ['s1', 'resolved', 'closed'],
  // normalizeStatus of the Huntress client, and HUNTRESS_RESOLVED_STATUSES (huntress_incidents.status)
  ['huntress', 'open', 'open'],
  ['huntress', 'in_progress', 'in_progress'],
  ['huntress', 'resolved', 'closed'],
  ['huntress', 'closed', 'closed'],
  ['huntress', 'dismissed', 'closed'],
  // EDR_DETECTION_STATUSES (edr_detections.status)
  ['edr', 'open', 'open'],
  ['edr', 'unknown', 'open'],
  ['edr', 'in_progress', 'in_progress'],
  ['edr', 'mitigated', 'contained'],
  ['edr', 'resolved', 'closed'],
  ['edr', 'false_positive', 'closed'],
  ['edr', 'dismissed', 'closed'],
];

describe('findingStateOf', () => {
  it.each(STORED_WORDS)('every stored word maps to one state: %s %s is %s', (kind, status, state) => {
    expect(findingStateOf(kind, status)).toBe(state);
  });

  it('the map holds every word that is not open, and no other', () => {
    for (const kind of FINDING_KINDS) {
      const expected = Object.fromEntries(
        STORED_WORDS.filter(([k, , state]) => k === kind && state !== 'open').map(([, status, state]) => [status, state]),
      );
      expect(FINDING_STATUS_TO_STATE[kind], kind).toEqual(expected);
    }
  });

  it('knows every status of the EDR framework', () => {
    const listed = STORED_WORDS.filter(([kind]) => kind === 'edr').map(([, status]) => status);
    expect(listed.sort()).toEqual([...EDR_DETECTION_STATUSES].sort());
  });

  it.each(FINDING_KINDS)('an unknown word is open: %s', (kind) => {
    // Stored words are lower case and compared as they are, as the SQL of the list does.
    for (const word of ['', 'escalated', 'Escalated', 'ESCALATED', 'Resolved', 'QUARANTINED', ' resolved']) {
      expect(findingStateOf(kind, word), JSON.stringify(word)).toBe('open');
    }
  });

  it.each(FINDING_KINDS)('a word that is the name of an object member is open: %s', (kind) => {
    for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(findingStateOf(kind, word), word).toBe('open');
    }
  });

  it('opens on states that exist', () => {
    expect(FINDING_STATES).toEqual(expect.arrayContaining([...DEFAULT_FINDING_STATES]));
    expect(DEFAULT_FINDING_STATES).toEqual(['open', 'in_progress']);
  });
});

describe('finding keys', () => {
  const id = '5b0c6b1e-6f0f-4c39-9f0e-0c1f3a2b4d5e';

  it.each(FINDING_KINDS)('a key survives the round trip: %s', (kind) => {
    expect(findingKey(kind, id)).toBe(`${kind}:${id}`);
    expect(parseFindingKey(findingKey(kind, id))).toEqual({ kind, id });
  });

  it('only the first colon separates kind and id', () => {
    expect(parseFindingKey('s1:a:b')).toEqual({ kind: 's1', id: 'a:b' });
  });

  it.each(['', ':', 's1', 's1:', `:${id}`, `sentinelone:${id}`, `S1:${id}`, `constructor:${id}`, id])(
    'a key with an unknown kind or no id is null: %j',
    (value) => {
      expect(parseFindingKey(value)).toBeNull();
    },
  );
});

describe('severity', () => {
  it('the severity rank puts unknown beside medium', () => {
    expect(FINDING_SEVERITY_RANK).toEqual({ critical: 1, high: 2, medium: 3, unknown: 3, low: 4, info: 5 });
  });

  it('has the severities of the EDR framework', () => {
    expect([...FINDING_SEVERITIES].sort()).toEqual([...EDR_SEVERITIES].sort());
  });
});

describe('the contract', () => {
  it('names one incident source type for each kind', () => {
    expect(FINDING_INCIDENT_SOURCE_TYPE).toEqual({
      breeze: 'security_threat',
      s1: 's1_threat',
      huntress: 'huntress_incident',
      edr: 'edr_detection',
    });
  });

  // Checked by the compiler: an answer as the API sends it fits the types.
  it('an answer survives JSON', () => {
    const row: FindingRow = {
      key: 's1:row-1', kind: 's1', id: 'row-1', source: 'sentinelone',
      title: 'Example', category: null, severity: 'unknown', state: 'open', status: 'active',
      orgId: 'org-1', orgName: 'Example org',
      device: { id: 'device-1', hostname: 'example-pc', displayName: null, siteId: null, siteName: null },
      filePath: null, processName: null, foundAt: '2026-12-01T00:00:00.000Z', closedAt: null,
      incident: null, hasIncident: true, incidentRef: 'vendor-1', vendorLink: null, disconnected: false,
      actions: [{ name: 'quarantine' }, { name: 'create_incident', blocked: 'has_incident' }],
    };
    const list: FindingListAnswer = {
      data: [row],
      pagination: { page: 1, limit: 50, total: 1 },
      counts: {
        state: { open: 1, in_progress: 0, contained: 0, closed: 0 },
        severity: { critical: 0, high: 0, medium: 0, low: 0, info: 0, unknown: 1 },
        withoutIncident: 0,
      },
      sources: [{ source: 'sentinelone', connected: null, lastSyncAt: null, stale: null, partial: null, hiddenDisconnected: 0 }],
      siteLimited: false,
    };
    const detail: FindingDetailAnswer = {
      data: { ...row, description: null, recommendation: null, mitre: [], lastActionError: null },
    };
    const link: IncidentFindingLink = { key: row.key, title: row.title };
    for (const answer of [list, detail, link]) expect(JSON.parse(JSON.stringify(answer))).toEqual(answer);
    // A server that says more: the last failed action of the row, and the source of an incident's finding.
    const failed: FindingRow = { ...row, lastActionFailure: { action: 'quarantine', at: '2026-12-02T00:00:00.000Z' } };
    const clean: FindingRow = { ...row, lastActionFailure: null };
    const named: IncidentFindingLink = { ...link, source: 'bitdefender' };
    for (const answer of [failed, clean, named]) expect(JSON.parse(JSON.stringify(answer))).toEqual(answer);
  });
});
