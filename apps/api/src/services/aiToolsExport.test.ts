import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AiTool } from './aiTools';

const createArtifact = vi.fn();
vi.mock('./artifacts/artifactService', () => ({ createArtifact: (i: unknown) => createArtifact(i) }));
// W01's region accessor — the only region source (reconciliation R1).
// Partially mocked (importOriginal + spread) rather than a bare replacement:
// a transitive import (aiToolsExportDatasets -> aiTools -> aiToolsM365) reads
// other config/env exports (e.g. DELEGANT_BASE_URL), and a bare mock object
// starves them, failing the whole module graph before this test's handler
// ever runs.
vi.mock('../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/env')>();
  return { ...actual, breezeRegion: () => 'eu' as const };
});
vi.mock('./aiAgents/runProgress', () => ({ emitRunProgress: vi.fn(async () => undefined) }));

const sanitizeThrownToolError = vi.fn((..._a: unknown[]) => 'sanitized');
vi.mock('./aiToolErrors', () => ({ sanitizeThrownToolError: (...a: unknown[]) => sanitizeThrownToolError(...a) }));

const createPager = vi.fn();
vi.mock('./aiToolsExportDatasets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aiToolsExportDatasets')>();
  return {
    ...actual,
    DATASET_ADAPTERS: new Proxy({}, {
      get: () => ({ tier: 1, deviceScoped: false, createPager: (r: unknown) => createPager(r) }),
      has: () => true,
      ownKeys: () => [...actual.EXPORT_DATASETS],
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    }),
  };
});

const { registerExportTools } = await import('./aiToolsExport');

/** A run's auth context: the run id rides on the principal (agentAuthContext.ts:78). */
const auth = {
  orgId: 'org-1', accessibleOrgIds: ['org-1'], allowedSiteIds: null,
  principal: { kind: 'ai_agent', agentId: 'agent-1', runId: 'run-1' },
  user: { id: 'agent-1' },
} as never;
/** A direct chat/MCP caller: a human principal, so no run to own the artifact. */
const chatAuth = {
  orgId: 'org-1', accessibleOrgIds: ['org-1'], allowedSiteIds: null,
  principal: { kind: 'user', userId: 'u1' },
  user: { id: 'u1' },
} as never;

function getTool(): AiTool {
  const map = new Map<string, AiTool>();
  registerExportTools(map);
  const tool = map.get('export_dataset');
  if (!tool) throw new Error('export_dataset not registered');
  return tool;
}

function pagesOf(pages: Array<{ rows: Array<Record<string, unknown>>; nextCursor: string | null }>) {
  let i = 0;
  return async () => pages[i++] ?? { rows: [], nextCursor: null };
}

describe('export_dataset', () => {
  beforeEach(() => {
    createArtifact.mockReset();
    createPager.mockReset();
    createArtifact.mockImplementation(async (input: { body: NodeJS.ReadableStream }) => {
      const chunks: Buffer[] = [];
      for await (const c of input.body) chunks.push(Buffer.from(c as Buffer));
      const bytes = Buffer.concat(chunks);
      return { id: 'art-1', bytes: bytes.length, sha256: 'sha', headPreview: '', tailPreview: '' };
    });
  });

  it('is Tier 1, capture-exempt and device-gated on deviceIds', () => {
    const tool = getTool();
    expect(tool.tier).toBe(1);
    expect(tool.captureExempt).toBe(true);
    expect(tool.deviceArgs).toEqual(['deviceIds']);
    expect(tool.definition.name).toBe('export_dataset');
  });

  it('pages a three-page source to completion and returns one artifact handle', async () => {
    createPager.mockResolvedValue(pagesOf([
      { rows: [{ id: 1 }, { id: 2 }], nextCursor: 'c1' },
      { rows: [{ id: 3 }], nextCursor: 'c2' },
      { rows: [{ id: 4 }], nextCursor: null },
    ]));
    const tool = getTool();
    const raw = await tool.handler({ dataset: 'event_logs', format: 'jsonl' }, auth, { runTargets: [], stagedBytesRemaining: 1_000_000 });
    const parsed = JSON.parse(raw);
    expect(parsed.artifact.handle).toBe('art-1');
    expect(parsed.artifact.rows).toBe(4);
    expect(parsed.truncated).toBe(false);
    expect(createArtifact).toHaveBeenCalledTimes(1);
    expect(createArtifact.mock.calls[0]![0]).toMatchObject({
      orgId: 'org-1', runId: 'run-1', kind: 'input_capture',
      createdByTool: 'export_dataset', contentType: 'application/x-ndjson', region: 'eu',
      dataset: 'event_logs',
    });
  });

  it('stops at the row cap and reports truncated: true', async () => {
    createPager.mockResolvedValue(pagesOf([
      { rows: [{ id: 1 }, { id: 2 }], nextCursor: 'c1' },
      { rows: [{ id: 3 }, { id: 4 }], nextCursor: 'c2' },
    ]));
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs', format: 'jsonl', maxRows: 3 }, auth,
      { runTargets: [], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.artifact.rows).toBe(3);
    expect(parsed.truncated).toBe(true);
    // A dataset read in one query needs the cap before it reads (#14914).
    expect(createPager.mock.calls[0]![0]).toMatchObject({ maxRows: 3 });
  });

  it('returns a typed artifact_bytes_exceeded error when the byte cap is crossed', async () => {
    createPager.mockResolvedValue(pagesOf([
      { rows: [{ blob: 'x'.repeat(4096) }], nextCursor: 'more' },
      { rows: [{ blob: 'x'.repeat(4096) }], nextCursor: 'more' },
    ]));
    createArtifact.mockImplementation(async (input: { body: NodeJS.ReadableStream }) => {
      for await (const _ of input.body) { /* drain until the writer throws */ }
      return { id: 'never', bytes: 0 };
    });
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs', format: 'jsonl' }, auth,
      { runTargets: [], stagedBytesRemaining: 4096 },
    ));
    expect(parsed.error).toBe('artifact_bytes_exceeded');
  });

  it('treats an exhausted stagedBytesRemaining (0) as zero budget, not "no override"', async () => {
    // 0 is falsy in JS — a naive `context?.stagedBytesRemaining && ...` check
    // would silently grant the full EXPORT_DEFAULT_MAX_BYTES default instead
    // of refusing. W04 sets exactly 0 when a run's staged-byte budget is spent.
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    createArtifact.mockImplementation(async (input: { body: NodeJS.ReadableStream }) => {
      for await (const _ of input.body) { /* drain until the writer throws */ }
      return { id: 'never', bytes: 0 };
    });
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs', format: 'jsonl' }, auth,
      { runTargets: [], stagedBytesRemaining: 0 },
    ));
    expect(parsed.error).toBe('artifact_bytes_exceeded');
  });

  it('refuses deviceIds outside the run targets', async () => {
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs', deviceIds: ['d1', 'd-outside'] }, auth,
      { runTargets: ['d1'], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.error).toBe('device_outside_run_targets');
    expect(createArtifact).not.toHaveBeenCalled();
  });

  it('allows any caller-reachable deviceIds when the run froze no target set', async () => {
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs', deviceIds: ['d-any'] }, auth,
      { runTargets: [], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.error).toBeUndefined();
  });

  it('takes the run id from the ai_agent principal, not from the context', async () => {
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const tool = getTool();
    await tool.handler({ dataset: 'event_logs' }, auth, { runTargets: [], stagedBytesRemaining: 1_000_000 });
    expect(createArtifact.mock.calls[0]![0]).toMatchObject({ runId: 'run-1', orgId: 'org-1' });
  });

  it('never owns the artifact by accessibleOrgIds[0] when the run carries no org (#6667)', async () => {
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const tool = getTool();
    const orglessRun = {
      ...(auth as Record<string, unknown>),
      orgId: null,
      accessibleOrgIds: ['org-1', 'org-2'],
    } as never;
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs' }, orglessRun, { runTargets: [], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.error).toBe('orgId is required: you have access to multiple organizations');
    expect(createArtifact).not.toHaveBeenCalled();
  });

  it('refuses a direct chat/MCP call with export_requires_run — an artifact needs an owning run', async () => {
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler({ dataset: 'event_logs' }, chatAuth));
    expect(parsed.error).toBe('export_requires_run');
    expect(createArtifact).not.toHaveBeenCalled();
  });

  it('escapes quotes and newlines in CSV output', async () => {
    createPager.mockResolvedValue(pagesOf([
      { rows: [{ name: 'say "hi"', note: 'a\nb' }], nextCursor: null },
    ]));
    let captured = '';
    createArtifact.mockImplementation(async (input: { body: NodeJS.ReadableStream }) => {
      const chunks: Buffer[] = [];
      for await (const c of input.body) chunks.push(Buffer.from(c as Buffer));
      captured = Buffer.concat(chunks).toString('utf8');
      return { id: 'art-csv', bytes: captured.length };
    });
    const tool = getTool();
    await tool.handler({ dataset: 'event_logs', format: 'csv' }, auth, { runTargets: [], stagedBytesRemaining: 1e6 });
    expect(captured.split('\n')[0]).toBe('"name","note"');
    expect(captured).toContain('"say ""hi"""');
    expect(captured).toContain('a\nb"');
  });

  const SEVEN = ['event_logs', 'agent_logs', 'device_inventory', 'software_inventory', 'metrics', 'vulnerabilities', 'custom_fields'];

  it('refuses a dataset outside the frozen export grants, before any pager or artifact', async () => {
    const parsed = JSON.parse(await getTool().handler({ dataset: 'metrics' }, auth,
      { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: { datasets: ['event_logs'], sensitiveGates: [] } }) as string);
    expect(parsed).toMatchObject({ error: 'dataset_not_permitted', dataset: 'metrics', permitted: ['event_logs'] });
    expect(createPager).not.toHaveBeenCalled();
    expect(createArtifact).not.toHaveBeenCalled();
  });

  it('an empty frozen dataset set refuses every dataset', async () => {
    for (const dataset of SEVEN) {
      const parsed = JSON.parse(await getTool().handler({ dataset }, auth,
        { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: { datasets: [], sensitiveGates: [] } }) as string);
      expect(parsed.error).toBe('dataset_not_permitted');
    }
    expect(createPager).not.toHaveBeenCalled();
  });

  it('malformed frozen grants fail closed (nothing permitted), never fall back to legacy', async () => {
    const parsed = JSON.parse(await getTool().handler({ dataset: 'metrics' }, auth,
      { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: { datasets: 'metrics' } as never }) as string);
    expect(parsed).toMatchObject({ error: 'dataset_not_permitted', permitted: [] });
    expect(createPager).not.toHaveBeenCalled();
  });

  it('no frozen grants (a run admitted before W02): the original seven, legacy grants on the request, security rows reported withheld', async () => {
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const parsed = JSON.parse(await getTool().handler({ dataset: 'event_logs' }, auth, { runTargets: ['d1'], stagedBytesRemaining: 1_000_000 }) as string);
    expect(parsed.error).toBeUndefined();
    expect(parsed.sensitiveRowsWithheld).toEqual(['security_events']);
    expect(createPager.mock.calls[0]![0]).toMatchObject({ exportGrants: { datasets: SEVEN, sensitiveGates: [] }, notes: [] });
  });

  it('W05: change_log without the user_account_changes gate reports those rows withheld; with it, nothing withheld', async () => {
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const without = JSON.parse(await getTool().handler({ dataset: 'change_log' }, auth,
      { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: { datasets: ['change_log'], sensitiveGates: ['security_events'] } }) as string);
    expect(without.error).toBeUndefined();
    expect(without.sensitiveRowsWithheld).toEqual(['user_account_changes']);
    createPager.mockResolvedValue(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const withGate = JSON.parse(await getTool().handler({ dataset: 'change_log' }, auth,
      { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: { datasets: ['change_log'], sensitiveGates: ['user_account_changes'] } }) as string);
    expect(withGate).not.toHaveProperty('sensitiveRowsWithheld');
  });

  it('copies adapter notes into the result; omits notes and sensitiveRowsWithheld when there are none', async () => {
    createPager.mockImplementationOnce(async (r: { notes: string[] }) => { r.notes.push('a note'); return pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]); });
    const grants = { datasets: SEVEN, sensitiveGates: ['security_events' as const] };
    const withNote = JSON.parse(await getTool().handler({ dataset: 'event_logs' }, auth, { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: grants }) as string);
    expect(withNote.notes).toEqual(['a note']);
    expect(withNote.sensitiveRowsWithheld).toBeUndefined();
    createPager.mockResolvedValueOnce(pagesOf([{ rows: [{ id: 1 }], nextCursor: null }]));
    const plain = JSON.parse(await getTool().handler({ dataset: 'metrics' }, auth, { runTargets: ['d1'], stagedBytesRemaining: 1_000_000, exportGrants: grants }) as string);
    expect(plain).not.toHaveProperty('notes');
    expect(plain).not.toHaveProperty('sensitiveRowsWithheld');
  });

  it('states that a capped export sets truncated (on the dataset parameter: the description is at its budget)', () => {
    const props = getTool().definition.input_schema.properties as Record<string, { description: string }>;
    expect(props.dataset!.description).toContain('capped exports set truncated');
  });

  it('rejects an unknown dataset', async () => {
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler({ dataset: 'passwords' }, auth));
    expect(parsed.error).toBe('unknown_dataset');
  });

  it('returns a clean error instead of the generic export_failed path when the pager refuses on the sensitive-category gate', async () => {
    const { SensitiveEventLogAccessError } = await import('./eventLogSensitivity');
    sanitizeThrownToolError.mockClear();
    createPager.mockResolvedValue(() => { throw new SensitiveEventLogAccessError(); });
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs' }, auth,
      { runTargets: [], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.error).toBe('sensitive_category_forbidden');
    expect(sanitizeThrownToolError).not.toHaveBeenCalled();
  });

  it('does not silently resolve an ambiguous multi-org auth to the device-page write default (#6675)', async () => {
    const tool = getTool();
    const partnerAuthWithWriteDefault = {
      orgId: null,
      accessibleOrgIds: ['org-1', 'org-2'],
      allowedSiteIds: null,
      canAccessOrg: (id: string) => id === 'org-1' || id === 'org-2',
      aiWriteDefaultOrgId: 'org-2',
      principal: { kind: 'ai_agent', agentId: 'agent-1', runId: 'run-1' },
      user: { id: 'agent-1' },
    } as never;
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs' }, partnerAuthWithWriteDefault,
      { runTargets: [], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.error).toBe('orgId is required: you have access to multiple organizations');
    expect(createArtifact).not.toHaveBeenCalled();
  });

  it.each(['reliability_scores', 'reliability_history', 'reliability_events', 'boot_performance', 'hardware_events', 'service_checks',
    'alerts', 'patch_state', 'patch_attempts', 'change_log'])(
    'a legacy run (no exportGrants) cannot export %s', async (dataset) => {
      const out = JSON.parse(await getTool().handler({ dataset }, auth, { runTargets: ['d1'], stagedBytesRemaining: 1_000_000 }) as string);
      expect(out.error).toBe('dataset_not_permitted');
      expect(createPager).not.toHaveBeenCalled();
    });

  it('the tool text states the time range rule and the dataset caveats (description budget: rules live on the params)', async () => {
    const def = getTool().definition;
    const props = def.input_schema.properties as Record<string, { description: string }>;
    expect(def.description).toContain('workspace_stage');
    expect(props.filters!.description).toContain('timeRange');
    expect(props.filters!.description).toContain('max 180 d');
    expect(props.filters!.description).toContain('ignored by current state');
    // W05: the two array filters.
    expect(props.filters!.description).toContain('patch_state status[]');
    expect(props.filters!.description).toContain('change_log changeType[]');
    expect(props.dataset!.description).toContain('service_checks: non-running only');
    // The per-dataset rules (withheld rows, dedupe keys) travel as result notes.
    expect(props.dataset!.description).toContain('notes in the result');
    expect(getTool().searchHint).toContain('reliability');
    for (const hint of ['alerts', 'patches', 'change log']) expect(getTool().searchHint).toContain(hint);
    // The SDK surface (what an analysis run's model sees) carries the same wording.
    const sdk = await import('node:fs/promises').then((fs) => fs.readFile(new URL('./aiAgentSdkTools.ts', import.meta.url), 'utf8'));
    expect(sdk).toContain('dataset: z.enum(EXPORT_DATASETS).describe(EXPORT_DATASET_PARAM_DESCRIPTION)');
    expect(sdk).toContain('.describe(EXPORT_FILTERS_PARAM_DESCRIPTION)');
  });

  it('maps ExportFilterError to its code, not export_failed', async () => {
    const { ExportFilterError } = await import('./aiToolsExportShared');
    sanitizeThrownToolError.mockClear();
    createPager.mockRejectedValueOnce(new ExportFilterError('invalid_time_range', 'filters.timeRange spans more than 180 days; narrow it.'));
    const out = JSON.parse(await getTool().handler({ dataset: 'event_logs' }, auth,
      { runTargets: ['d1'], stagedBytesRemaining: 1_000_000 }) as string);
    expect(out).toEqual({ error: 'invalid_time_range', message: 'filters.timeRange spans more than 180 days; narrow it.' });
    expect(sanitizeThrownToolError).not.toHaveBeenCalled();
    expect(createArtifact).not.toHaveBeenCalled();
  });

  it('logs orgId/runId/dataset context when an unexpected error escapes the handler', async () => {
    sanitizeThrownToolError.mockClear();
    createPager.mockRejectedValueOnce(new Error('boom'));
    const tool = getTool();
    const parsed = JSON.parse(await tool.handler(
      { dataset: 'event_logs' }, auth,
      { runTargets: [], stagedBytesRemaining: 1_000_000 },
    ));
    expect(parsed.error).toBe('export_failed');
    expect(sanitizeThrownToolError).toHaveBeenCalledTimes(1);
    expect(sanitizeThrownToolError.mock.calls[0]![2]).toMatchObject({
      orgId: 'org-1', runId: 'run-1', dataset: 'event_logs',
    });
  });
});
