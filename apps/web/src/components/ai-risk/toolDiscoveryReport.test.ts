import { describe, expect, it } from 'vitest';
import { parseToolDiscoveryReport } from './toolDiscoveryReport';

// #12421 W04: the wire shape of GET /ai/admin/tool-discovery
// (apps/api/src/routes/aiToolDiscovery.ts, keys pinned there by
// TOOL_DISCOVERY_RESPONSE_KEYS). The panel reads only what this parser keeps,
// so a field the API renames or drops shows up here, not as a blank tile.
const WIRE = {
  searchesPerTurn: { p50: 1, p90: 3, max: 6 },
  emptySearchRate: 0.25,
  turns: 12,
  searches: 20,
  topEmptyQueries: [{ query: 'restart the print spooler', count: 2 }],
  neverDiscovered: ['get_sla_breaches', 'list_quotes'],
  discoveredNotCalled: [{ tool: 'manage_processes', discovered: 4, called: 0 }],
  perTool: [{
    tool: 'manage_services',
    calls: 5,
    byStatus: { completed: 3, refused: 2 },
    byDiscovery: { always_loaded: 0, searched_this_turn: 4, loaded_earlier: 1, unknown: 0 },
    schemaInvalid: 2,
    schemaInvalidRate: 0.4,
    byFingerprint: { 'fp-1': { calls: 5, schemaInvalid: 2 } },
  }],
  searchHintCandidates: [{ word: 'spooler', count: 2 }],
  e1: { questions: 3, orgs: 1, calls: { p50: 1, p90: 2, max: 2 }, depthProxy: { p50: 1, p90: 1, max: 1 }, distinctDevices: { p50: 0, p90: 1, max: 1 } },
  e2: { fleetShapedQuestions: 0, shapes: [], longTailShare: 0 },
};

describe('parseToolDiscoveryReport', () => {
  it('keeps every field the panel renders', () => {
    expect(parseToolDiscoveryReport(WIRE)).toEqual({
      turns: 12,
      searches: 20,
      searchesPerTurn: { p50: 1, p90: 3, max: 6 },
      emptySearchRate: 0.25,
      topEmptyQueries: [{ query: 'restart the print spooler', count: 2 }],
      neverDiscovered: ['get_sla_breaches', 'list_quotes'],
      discoveredNotCalled: [{ tool: 'manage_processes', discovered: 4 }],
      perTool: [{
        tool: 'manage_services',
        calls: 5,
        schemaInvalid: 2,
        schemaInvalidRate: 0.4,
        byDiscovery: { always_loaded: 0, searched_this_turn: 4, loaded_earlier: 1, unknown: 0 },
      }],
      searchHintCandidates: [{ word: 'spooler', count: 2 }],
    });
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'Not Found'],
    ['an error body', { error: 'Not found' }],
    ['a body without perTool', { ...WIRE, perTool: undefined }],
    ['a body without turns', { ...WIRE, turns: undefined }],
  ])('returns null for %s (not this report)', (_label, body) => {
    expect(parseToolDiscoveryReport(body)).toBeNull();
  });

  // Strict on purpose: a renamed or dropped field must show the error state,
  // not a plausible "0" or "0%" next to real counts, and a malformed row must
  // not quietly shorten a list.
  const perToolRow = WIRE.perTool[0]!;
  it.each([
    ['searches missing', { ...WIRE, searches: undefined }],
    ['emptySearchRate not a number', { ...WIRE, emptySearchRate: 'NaN' }],
    ['searchesPerTurn missing', { ...WIRE, searchesPerTurn: undefined }],
    ['searchesPerTurn.p90 missing', { ...WIRE, searchesPerTurn: { p50: 1, max: 6 } }],
    ['a list that is not an array', { ...WIRE, topEmptyQueries: null }],
    ['neverDiscovered with a non-string', { ...WIRE, neverDiscovered: ['list_quotes', 7] }],
    ['a top-search entry without a query', { ...WIRE, topEmptyQueries: [{ count: 4 }] }],
    ['a not-called entry without a count', { ...WIRE, discoveredNotCalled: [{ tool: 'manage_processes' }] }],
    ['a hint candidate without a count', { ...WIRE, searchHintCandidates: [{ word: 'spooler' }] }],
    ['a per-tool row without a tool', { ...WIRE, perTool: [{ ...perToolRow, tool: undefined }] }],
    ['a per-tool row with a renamed schemaInvalid', { ...WIRE, perTool: [{ ...perToolRow, schemaInvalid: undefined, invalid: 2 }] }],
    ['a per-tool row without schemaInvalidRate', { ...WIRE, perTool: [{ ...perToolRow, schemaInvalidRate: undefined }] }],
    ['a per-tool row without byDiscovery', { ...WIRE, perTool: [{ ...perToolRow, byDiscovery: undefined }] }],
    ['a per-tool row with a partial byDiscovery', { ...WIRE, perTool: [{ ...perToolRow, byDiscovery: { always_loaded: 2 } }] }],
    ['a per-tool entry that is not an object', { ...WIRE, perTool: ['junk'] }],
  ])('returns null when a rendered field breaks the contract: %s', (_label, body) => {
    expect(parseToolDiscoveryReport(body)).toBeNull();
  });

  it('accepts the all-zero report of a quiet window (control)', () => {
    const quiet = {
      ...WIRE, turns: 0, searches: 0, emptySearchRate: 0, searchesPerTurn: { p50: 0, p90: 0, max: 0 },
      topEmptyQueries: [], neverDiscovered: [], discoveredNotCalled: [], perTool: [], searchHintCandidates: [],
    };
    expect(parseToolDiscoveryReport(quiet)).toMatchObject({ turns: 0, perTool: [], emptySearchRate: 0 });
  });
});
