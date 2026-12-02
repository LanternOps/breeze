/**
 * Wire parser for GET /ai/admin/tool-discovery (#12421 W04). The API's
 * response keys are pinned by TOOL_DISCOVERY_RESPONSE_KEYS in
 * apps/api/src/routes/aiToolDiscovery.ts; this keeps only what the Tool
 * discovery panel renders. A body that is not this report (an older API's
 * 404 body, an HTML error page), or one where any rendered field is missing or
 * of the wrong type, parses to null so the panel shows its error state. The
 * parser is strict on purpose: the API always sends every field as a finite
 * number, so a default here could only turn a renamed field into a plausible
 * "0" or "0%", or quietly shorten a list.
 */

export interface DiscoveryPercentiles {
  p50: number;
  p90: number;
  max: number;
}

export interface ToolDiscoveryByDiscovery {
  always_loaded: number;
  searched_this_turn: number;
  loaded_earlier: number;
  unknown: number;
}

export interface ToolDiscoveryToolRow {
  tool: string;
  calls: number;
  schemaInvalid: number;
  schemaInvalidRate: number;
  byDiscovery: ToolDiscoveryByDiscovery;
}

export interface ToolDiscoveryReport {
  turns: number;
  searches: number;
  searchesPerTurn: DiscoveryPercentiles;
  emptySearchRate: number;
  topEmptyQueries: Array<{ query: string; count: number }>;
  neverDiscovered: string[];
  discoveredNotCalled: Array<{ tool: string; discovered: number }>;
  perTool: ToolDiscoveryToolRow[];
  searchHintCandidates: Array<{ word: string; count: number }>;
}

type Obj = Record<string, unknown>;

/** Thrown inside the parser when a rendered field breaks the contract. */
class ContractBreak extends Error {}

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function obj(v: unknown, field: string): Obj {
  if (!isObj(v)) throw new ContractBreak(field);
  return v;
}

function num(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ContractBreak(field);
  return v;
}

function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new ContractBreak(field);
  return v;
}

function list<T>(v: unknown, field: string, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(v)) throw new ContractBreak(field);
  return v.map(item);
}

function toolRow(v: unknown): ToolDiscoveryToolRow {
  const row = obj(v, 'perTool[]');
  const d = obj(row.byDiscovery, 'perTool[].byDiscovery');
  return {
    tool: str(row.tool, 'perTool[].tool'),
    calls: num(row.calls, 'perTool[].calls'),
    schemaInvalid: num(row.schemaInvalid, 'perTool[].schemaInvalid'),
    schemaInvalidRate: num(row.schemaInvalidRate, 'perTool[].schemaInvalidRate'),
    byDiscovery: {
      always_loaded: num(d.always_loaded, 'byDiscovery.always_loaded'),
      searched_this_turn: num(d.searched_this_turn, 'byDiscovery.searched_this_turn'),
      loaded_earlier: num(d.loaded_earlier, 'byDiscovery.loaded_earlier'),
      unknown: num(d.unknown, 'byDiscovery.unknown'),
    },
  };
}

export function parseToolDiscoveryReport(body: unknown): ToolDiscoveryReport | null {
  try {
    const b = obj(body, 'body');
    const spt = obj(b.searchesPerTurn, 'searchesPerTurn');
    return {
      turns: num(b.turns, 'turns'),
      searches: num(b.searches, 'searches'),
      searchesPerTurn: {
        p50: num(spt.p50, 'searchesPerTurn.p50'),
        p90: num(spt.p90, 'searchesPerTurn.p90'),
        max: num(spt.max, 'searchesPerTurn.max'),
      },
      emptySearchRate: num(b.emptySearchRate, 'emptySearchRate'),
      topEmptyQueries: list(b.topEmptyQueries, 'topEmptyQueries', (e) => {
        const q = obj(e, 'topEmptyQueries[]');
        return { query: str(q.query, 'topEmptyQueries[].query'), count: num(q.count, 'topEmptyQueries[].count') };
      }),
      neverDiscovered: list(b.neverDiscovered, 'neverDiscovered', (e) => str(e, 'neverDiscovered[]')),
      discoveredNotCalled: list(b.discoveredNotCalled, 'discoveredNotCalled', (e) => {
        const d = obj(e, 'discoveredNotCalled[]');
        return { tool: str(d.tool, 'discoveredNotCalled[].tool'), discovered: num(d.discovered, 'discoveredNotCalled[].discovered') };
      }),
      perTool: list(b.perTool, 'perTool', toolRow),
      searchHintCandidates: list(b.searchHintCandidates, 'searchHintCandidates', (e) => {
        const w = obj(e, 'searchHintCandidates[]');
        return { word: str(w.word, 'searchHintCandidates[].word'), count: num(w.count, 'searchHintCandidates[].count') };
      }),
    };
  } catch (err) {
    if (!(err instanceof ContractBreak)) throw err;
    // Name the field so a contract break is findable from the browser console.
    if (isObj(body)) console.error('[ai-risk] tool discovery report does not match the contract at', err.message);
    return null;
  }
}
