// Example findings for the tests of the combined threat list, one builder for
// each kind and state. They answer in place of `GET /security/findings`.
import {
  FINDING_KINDS, FINDING_SEVERITIES, FINDING_STATES, FINDING_STATUS_TO_STATE, findingKey, findingStateOf,
  type FindingAction, type FindingDetail, type FindingKind, type FindingListAnswer, type FindingRow, type FindingState,
} from '@breeze/shared';

export const EXAMPLE_ORG = { id: '0a000000-0000-4000-8000-000000000001', name: 'Example Org' };
export const EXAMPLE_DEVICE = {
  id: '0d000000-0000-4000-8000-000000000001',
  hostname: 'pc-01',
  displayName: 'Front desk',
  siteId: '05000000-0000-4000-8000-000000000001',
  siteName: 'Main office',
};

const OPEN_WORD: Record<FindingKind, string> = { breeze: 'detected', s1: 'active', huntress: 'open', edr: 'open' };

/** The first stored word of the kind for the state; undefined for a state that the kind does not have. */
function wordFor(kind: FindingKind, state: FindingState): string | undefined {
  if (state === 'open') return OPEN_WORD[kind];
  return Object.entries(FINDING_STATUS_TO_STATE[kind]).find(([, to]) => to === state)?.[0];
}

const OWN: Record<FindingKind, Pick<FindingRow, 'id' | 'source' | 'title' | 'category' | 'severity' | 'filePath' | 'processName' | 'vendorLink' | 'incidentRef'>> = {
  breeze: {
    id: 'b0000000-0000-4000-8000-000000000001', source: 'breeze', title: 'Eicar-Test-File', category: 'malware', severity: 'high',
    filePath: 'C:\\Temp\\eicar.com', processName: null, vendorLink: null, incidentRef: 'b0000000-0000-4000-8000-000000000001',
  },
  s1: {
    id: 'c0000000-0000-4000-8000-000000000001', source: 'sentinelone', title: 'example.exe', category: 'Malware', severity: 'critical',
    filePath: 'C:\\Users\\Public\\example.exe', processName: 'example.exe', vendorLink: null, incidentRef: 's1-threat-1',
  },
  huntress: {
    id: 'e0000000-0000-4000-8000-000000000001', source: 'huntress', title: 'Persistent foothold', category: 'Footholds', severity: 'medium',
    filePath: null, processName: null, vendorLink: 'https://huntress.example.com/incidents/1', incidentRef: 'huntress-incident-1',
  },
  edr: {
    id: 'f0000000-0000-4000-8000-000000000001', source: 'bitdefender', title: 'Suspicious script', category: null, severity: 'unknown',
    filePath: '/tmp/example.sh', processName: 'sh', vendorLink: 'https://gravityzone.example.com/incidents/1', incidentRef: 'f0000000-0000-4000-8000-000000000001',
  },
};

/** What the server offers on the row (spec §4.5). */
function actionsOf({ kind, state, disconnected, hasIncident }: Pick<FindingRow, 'kind' | 'state' | 'disconnected' | 'hasIncident'>): FindingAction[] {
  const action = (name: FindingAction['name'], blocked?: FindingAction['blocked']): FindingAction => (blocked ? { name, blocked } : { name });
  const incident = action('create_incident', hasIncident ? 'has_incident' : undefined);
  const whileOpen = state === 'closed' ? 'closed' : state === 'contained' ? 'already_contained' : undefined;
  if (kind === 'breeze') {
    const restore = state === 'contained' ? undefined : state === 'closed' ? 'closed' : 'wrong_state';
    return [action('quarantine', whileOpen), action('remove', whileOpen), action('restore', restore), incident];
  }
  if (kind === 's1') {
    const blocked = disconnected ? 'disconnected' : whileOpen;
    return [action('quarantine', blocked), action('kill', blocked), action('rollback', blocked), incident];
  }
  return [incident];
}

/**
 * A finding of the kind, open unless `over` says otherwise. `status`, `closedAt`
 * and `actions` follow the state, and `key` and `state` the id and the status,
 * where `over` does not name them. Give several rows of one kind an `id` each.
 */
export function exampleRow(kind: FindingKind, over: Partial<Omit<FindingRow, 'kind'>> = {}): FindingRow {
  const state = over.state ?? (over.status === undefined ? 'open' : findingStateOf(kind, over.status));
  const status = over.status ?? wordFor(kind, state);
  if (status === undefined) throw new Error(`[threatsTestKit] a finding of ${kind} is never ${state}`);
  const row = {
    ...OWN[kind],
    kind,
    key: findingKey(kind, over.id ?? OWN[kind].id),
    status,
    orgId: EXAMPLE_ORG.id,
    orgName: EXAMPLE_ORG.name,
    device: EXAMPLE_DEVICE,
    foundAt: '2026-12-01T10:00:00.000Z',
    closedAt: state === 'closed' ? '2026-12-02T10:00:00.000Z' : null,
    incident: null,
    hasIncident: (over.incident ?? null) !== null,
    disconnected: false,
    ...over,
    state,
  };
  return { ...row, actions: over.actions ?? actionsOf(row) };
}

/** One row for each kind and state that exists. */
export const EXAMPLE_ROWS: FindingRow[] = FINDING_KINDS.flatMap((kind, k) =>
  FINDING_STATES.filter((state) => wordFor(kind, state) !== undefined).map((state, s) =>
    exampleRow(kind, { state, id: `a0000000-0000-4000-8000-0000000000${k}${s}` })));

/** The list's answer with these rows. The counts are those of the rows. */
export function exampleAnswer(rows: FindingRow[], over: Partial<FindingListAnswer> = {}): FindingListAnswer {
  const count = <K extends string>(keys: readonly K[], of: (row: FindingRow) => K) =>
    Object.fromEntries(keys.map((key) => [key, rows.filter((row) => of(row) === key).length])) as Record<K, number>;
  return {
    data: rows,
    pagination: { page: 1, limit: 50, total: rows.length },
    counts: {
      state: count(FINDING_STATES, (row) => row.state),
      severity: count(FINDING_SEVERITIES, (row) => row.severity),
      withoutIncident: rows.filter((row) => !row.hasIncident).length,
    },
    sources: [{ source: 'breeze', connected: true, lastSyncAt: null, stale: false, partial: false, hiddenDisconnected: 0 }],
    siteLimited: false,
    ...over,
  };
}

/** The answer for one finding. */
export function exampleDetail(row: FindingRow, over: Partial<FindingDetail> = {}): FindingDetail {
  return { ...row, description: 'What was found.', recommendation: 'What to do about it.', mitre: ['T1059'], lastActionError: null, ...over };
}
