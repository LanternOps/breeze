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

  it('drops malformed list entries and defaults missing optional fields', () => {
    const parsed = parseToolDiscoveryReport({
      turns: 1,
      perTool: [
        { tool: 'query_devices', calls: 2, byDiscovery: { always_loaded: 2 } },
        { calls: 3 },
        'junk',
      ],
      topEmptyQueries: [{ query: 'disk full', count: 1 }, { count: 4 }],
      neverDiscovered: ['list_quotes', 7],
      discoveredNotCalled: [{ discovered: 1 }],
      searchHintCandidates: [{ word: 'spooler' }],
      emptySearchRate: 'NaN',
    });
    expect(parsed).toEqual({
      turns: 1,
      searches: 0,
      searchesPerTurn: { p50: 0, p90: 0, max: 0 },
      emptySearchRate: 0,
      topEmptyQueries: [{ query: 'disk full', count: 1 }],
      neverDiscovered: ['list_quotes'],
      discoveredNotCalled: [],
      perTool: [{
        tool: 'query_devices',
        calls: 2,
        schemaInvalid: 0,
        schemaInvalidRate: 0,
        byDiscovery: { always_loaded: 2, searched_this_turn: 0, loaded_earlier: 0, unknown: 0 },
      }],
      searchHintCandidates: [{ word: 'spooler', count: 0 }],
    });
  });
});
