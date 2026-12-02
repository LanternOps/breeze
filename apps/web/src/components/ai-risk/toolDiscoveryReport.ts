/**
 * Wire parser for GET /ai/admin/tool-discovery (#12421 W04). The API's
 * response keys are pinned by TOOL_DISCOVERY_RESPONSE_KEYS in
 * apps/api/src/routes/aiToolDiscovery.ts; this keeps only what the Tool
 * discovery panel renders. A body that is not this report (an older API's
 * 404 body, an HTML error page) parses to null so the panel shows its error
 * state instead of an empty report.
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

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function percentiles(v: unknown): DiscoveryPercentiles {
  const o = isObj(v) ? v : {};
  return { p50: num(o.p50), p90: num(o.p90), max: num(o.max) };
}

function toolRow(v: unknown): ToolDiscoveryToolRow | null {
  if (!isObj(v)) return null;
  const tool = str(v.tool);
  if (!tool) return null;
  const d = isObj(v.byDiscovery) ? v.byDiscovery : {};
  return {
    tool,
    calls: num(v.calls),
    schemaInvalid: num(v.schemaInvalid),
    schemaInvalidRate: num(v.schemaInvalidRate),
    byDiscovery: {
      always_loaded: num(d.always_loaded),
      searched_this_turn: num(d.searched_this_turn),
      loaded_earlier: num(d.loaded_earlier),
      unknown: num(d.unknown),
    },
  };
}

export function parseToolDiscoveryReport(body: unknown): ToolDiscoveryReport | null {
  if (!isObj(body) || typeof body.turns !== 'number' || !Array.isArray(body.perTool)) return null;
  return {
    turns: num(body.turns),
    searches: num(body.searches),
    searchesPerTurn: percentiles(body.searchesPerTurn),
    emptySearchRate: num(body.emptySearchRate),
    topEmptyQueries: list(body.topEmptyQueries).flatMap((q) => {
      const query = isObj(q) ? str(q.query) : null;
      return query && isObj(q) ? [{ query, count: num(q.count) }] : [];
    }),
    neverDiscovered: list(body.neverDiscovered).filter((n): n is string => typeof n === 'string' && n.length > 0),
    discoveredNotCalled: list(body.discoveredNotCalled).flatMap((d) => {
      const tool = isObj(d) ? str(d.tool) : null;
      return tool && isObj(d) ? [{ tool, discovered: num(d.discovered) }] : [];
    }),
    perTool: body.perTool.map(toolRow).filter((r): r is ToolDiscoveryToolRow => r !== null),
    searchHintCandidates: list(body.searchHintCandidates).flatMap((w) => {
      const word = isObj(w) ? str(w.word) : null;
      return word && isObj(w) ? [{ word, count: num(w.count) }] : [];
    }),
  };
}
