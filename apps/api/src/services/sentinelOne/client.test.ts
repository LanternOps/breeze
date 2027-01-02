import { afterEach, describe, expect, it, vi } from 'vitest';
import { SentinelOneClient, SentinelOneHttpError } from './client';

const ORIGINAL_MAX_PAGES = process.env.S1_SYNC_MAX_PAGES;
const { safeFetchMock, captureExceptionMock } = vi.hoisted(() => ({
  safeFetchMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));
vi.mock('../sentry', () => ({ captureException: captureExceptionMock }));

vi.mock('../urlSafety', () => ({
  safeFetch: (...args: unknown[]) => safeFetchMock(...(args as [])),
}));

afterEach(() => {
  if (ORIGINAL_MAX_PAGES === undefined) {
    delete process.env.S1_SYNC_MAX_PAGES;
  } else {
    process.env.S1_SYNC_MAX_PAGES = ORIGINAL_MAX_PAGES;
  }
  vi.restoreAllMocks();
  safeFetchMock.mockReset();
});

describe('SentinelOneClient pagination safeguards', () => {
  it('warns when the configured page limit is reached', async () => {
    process.env.S1_SYNC_MAX_PAGES = '1';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'agent-1', computerName: 'DESKTOP-1' }],
        pagination: { nextCursor: 'cursor-2' }
      })
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token'
    });
    const { results, truncated } = await client.listAgents();

    expect(results).toHaveLength(1);
    expect(truncated).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Pagination limit reached.*S1_SYNC_MAX_PAGES/));
  });

  it('allows overriding page limit per client instance', async () => {
    process.env.S1_SYNC_MAX_PAGES = '1';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    safeFetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 'agent-1', computerName: 'DESKTOP-1' }],
          pagination: { nextCursor: 'cursor-2' }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [{ id: 'agent-2', computerName: 'DESKTOP-2' }],
          pagination: {}
        })
      });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
      maxPages: 2
    });
    const { results, truncated } = await client.listAgents();

    expect(results).toHaveLength(2);
    expect(truncated).toBe(false);
    expect(safeFetchMock).toHaveBeenCalledTimes(2);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('SentinelOneClient error handling', () => {
  it('rejects non-HTTPS management URLs before sending tokens', () => {
    expect(() => new SentinelOneClient({
      managementUrl: 'http://attacker.example.test',
      apiToken: 'token',
    })).toThrow('managementUrl must use HTTPS');
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('rejects HTTPS management URLs outside the .sentinelone.net allowlist before sending tokens', () => {
    expect(() => new SentinelOneClient({
      managementUrl: 'https://internal-vault.cluster.local',
      apiToken: 'token',
    })).toThrow(/sentinelone|allowed/i);
    // Fail closed: the token must never reach egress for a non-allowed host.
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('rejects look-alike hosts that only embed sentinelone.net as a substring', () => {
    // .endsWith('.sentinelone.net') correctly rejects this — the host ends with
    // .attacker.test, guarding against suffix-vs-substring confusion.
    expect(() => new SentinelOneClient({
      managementUrl: 'https://evil-sentinelone.net.attacker.test',
      apiToken: 'token',
    })).toThrow();
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('accepts regional/partner .sentinelone.net subdomains', () => {
    expect(() => new SentinelOneClient({
      managementUrl: 'https://usea1-partners.sentinelone.net',
      apiToken: 'token',
    })).not.toThrow();
  });

  it('throws a SentinelOneHttpError with body-free message and status on non-OK HTTP response', async () => {
    const bodyMarker = 'Unauthorized: Invalid API token';
    safeFetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => bodyMarker,
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'bad-token',
    });

    const error = await client.listAgents().then(
      () => { throw new Error('expected listAgents to reject'); },
      (err: unknown) => err,
    );

    // Typed error with structured status + raw body retained for server-side logging.
    expect(error).toBeInstanceOf(SentinelOneHttpError);
    const httpError = error as SentinelOneHttpError;
    expect(httpError.status).toBe(401);
    expect(httpError.responseBody).toContain(bodyMarker);

    // SECURITY: the upstream body must NOT be reflected into `.message` (the
    // tenant-visible surface). `.message` is the body-free status line only.
    expect(httpError.message).toBe('SentinelOne API GET /web/api/v2.1/agents failed (401)');
    expect(httpError.message).not.toContain(bodyMarker);
  });

  it('throws on non-object JSON response', async () => {
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => 'not-an-object',
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });

    await expect(client.listAgents()).rejects.toThrow('non-object');
  });

  it('returns empty activityId when isolating with no agent IDs', async () => {
    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });

    const result = await client.isolateAgents([]);
    expect(result.activityId).toBeNull();
  });

  it('returns empty activityId when running threat action with no threat IDs', async () => {
    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });

    const result = await client.runThreatAction('kill', []);
    expect(result.activityId).toBeNull();
  });

  it('drops agent records with no recognizable ID and warns', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: 'agent-1', computerName: 'DESKTOP-1' },
          { computerName: 'NO-ID-AGENT' }, // no id, agentId, or uuid
        ],
        pagination: {}
      }),
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });
    const { results } = await client.listAgents();

    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe('agent-1');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping agent record'));
  });
});

describe('a page the vendor answers wrongly', () => {
  const page = (body: Record<string, unknown>) => ({ ok: true, json: async () => body });
  const good = page({ data: [{ id: 'row-1' }], pagination: { nextCursor: 'cursor-2' } });
  const makeClient = () => new SentinelOneClient({ managementUrl: 'https://example.sentinelone.net', apiToken: 'token' });

  it.each([
    ['is missing', {}],
    ['is null', { data: null }],
    ['is an object', { data: { secret: 'vendor-text' } }],
  ])('fails the read when data %s, on the first page and on a later one', async (_name, body) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const before of [[], [good]]) {
      for (const list of ['listThreats', 'listAgents'] as const) {
        safeFetchMock.mockReset();
        captureExceptionMock.mockClear();
        for (const answer of before) safeFetchMock.mockResolvedValueOnce(answer);
        safeFetchMock.mockResolvedValueOnce(page({ ...body, pagination: {} }));

        const error = await makeClient()[list]().then(() => null, (e: Error) => e);
        expect(error?.message).toContain(list === 'listThreats' ? '/web/api/v2.1/threats' : '/web/api/v2.1/agents');
        expect(error?.message).not.toMatch(/secret|vendor-text/);
        expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      }
    }
  });

  it.each([
    ['first', [], 0],
    ['second', [good], 1],
  ])('calls the list cut off when the %s page is empty but names a next one', async (_name, before, count) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const answer of before) safeFetchMock.mockResolvedValueOnce(answer);
    safeFetchMock.mockResolvedValueOnce(page({ data: [], pagination: { nextCursor: 'cursor-3' } }));

    const { results, truncated } = await makeClient().listThreats();
    expect(results).toHaveLength(count);
    expect(truncated).toBe(true);
    const warnings = warnSpy.mock.calls.map(String).join('\n');
    expect(warnings).toContain('empty page');
    expect(warnings).not.toMatch(/limit|S1_SYNC_MAX_PAGES/i);
  });

  it('takes an empty last page as the end of the list', async () => {
    safeFetchMock.mockResolvedValueOnce(good).mockResolvedValueOnce(page({ data: [], pagination: { nextCursor: null } }));
    expect(await makeClient().listThreats()).toMatchObject({ results: [{ id: 'row-1' }], truncated: false });
  });
});

describe('SentinelOneClient agent normalization', () => {
  it('extracts siteId from a raw agent row (C1)', async () => {
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'a1', siteId: 'site-123', siteName: 'Acme' }],
        pagination: {}
      })
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token'
    });
    const { results } = await client.listAgents();

    expect(results).toHaveLength(1);
    expect(results[0]!.siteId).toBe('site-123');
    expect(results[0]!.siteName).toBe('Acme');
  });

  it('normalizes siteId to null when absent from the raw row', async () => {
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ id: 'a2', siteName: 'OtherSite' }],
        pagination: {}
      })
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token'
    });
    const { results } = await client.listAgents();

    expect(results).toHaveLength(1);
    expect(results[0]!.siteId).toBeNull();
  });
});

describe('SentinelOneClient site listing', () => {
  it('listSites returns site id, name, and registrationToken', async () => {
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          sites: [{ id: 's1', name: 'Acme', registrationToken: 'eyJ...' }]
        }
      })
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token'
    });
    const sites = await client.listSites();

    expect(sites).toEqual([
      { siteId: 's1', siteName: 'Acme', registrationToken: 'eyJ...' }
    ]);
    expect(safeFetchMock).toHaveBeenCalledWith(
      'https://example.sentinelone.net/web/api/v2.1/sites?limit=100',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'ApiToken token' }),
        timeoutMs: expect.any(Number),
      })
    );
  });
});

describe('SentinelOneClient activity status mapping', () => {
  it('maps SentinelOne activity status to internal statuses', async () => {
    const makeClient = () => new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });

    const cases = [
      ['failed', 'failed'],
      ['error_occurred', 'failed'],
      ['done', 'completed'],
      ['success', 'completed'],
      ['completed', 'completed'],
      ['in_progress', 'in_progress'],
      ['running', 'in_progress'],
      ['active', 'in_progress'],
      ['unknown_status', 'queued'],
    ] as const;

    for (const [input, expected] of cases) {
      safeFetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { status: input } }),
      });

      const client = makeClient();
      const result = await client.getActivityStatus('activity-1');
      expect(result.status).toBe(expected);
      safeFetchMock.mockReset();
    }
  });

  it('uses safeFetch so SentinelOne tokens are not sent to blocked internal hosts', async () => {
    safeFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [] }),
    });

    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });
    await client.listAgents();

    expect(safeFetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/example\.sentinelone\.net\/web\/api\/v2\.1\/agents/),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'ApiToken token' }),
        timeoutMs: expect.any(Number),
      })
    );
  });
});

describe('SentinelOneClient threat normalization', () => {
  async function readThreat(row: Record<string, unknown>) {
    safeFetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [row], pagination: {} }) });
    const client = new SentinelOneClient({
      managementUrl: 'https://example.sentinelone.net',
      apiToken: 'token',
    });
    return (await client.listThreats()).results[0]!;
  }

  const V21 = {
    id: 't1',
    agentRealtimeInfo: { agentId: 'agent-1', siteId: 'site-1' },
    mitigationStatus: [{ action: 'kill', status: 'success' }],
    threatInfo: {
      threatName: 'example.exe',
      classification: 'Trojan',
      confidenceLevel: 'suspicious',
      filePath: '/tmp/example',
      originatorProcess: 'bash',
      mitigationStatus: 'mitigated',
      incidentStatus: 'in_progress',
      createdAt: '2026-05-01T10:05:00Z',
      identifiedAt: '2026-05-01T10:00:00Z',
      updatedAt: '2026-05-02T10:00:00Z',
    },
  };

  it('reads a v2.1 record from agentRealtimeInfo and threatInfo', async () => {
    expect(await readThreat(V21)).toEqual({
      id: 't1',
      agentId: 'agent-1',
      siteId: 'site-1',
      threatName: 'example.exe',
      classification: 'Trojan',
      threatSeverity: 'medium',
      confidenceLevel: 'suspicious',
      processName: 'bash',
      filePath: '/tmp/example',
      mitigationStatus: 'mitigated',
      incidentStatus: 'in_progress',
      detectedAt: '2026-05-01T10:00:00Z',
      reportedAt: '2026-05-01T10:05:00Z',
      updatedAt: '2026-05-02T10:00:00Z',
      resolvedAt: null,
      mitreTechniques: undefined,
    });
  });

  it('takes the site at detection when the record does not name the present one', async () => {
    expect((await readThreat({ ...V21, agentRealtimeInfo: { agentId: 'agent-1' }, agentDetectionInfo: { siteId: 'site-2' } })).siteId)
      .toBe('site-2');
  });

  it('asks for the oldest change first', async () => {
    await readThreat(V21);
    const query = new URL(safeFetchMock.mock.calls.at(-1)![0] as string).searchParams;
    expect([query.get('sortBy'), query.get('sortOrder')]).toEqual(['updatedAt', 'asc']);
  });

  it('reads a record in the old flat form as before', async () => {
    expect(await readThreat({
      threatId: 't2',
      agentId: 'agent-2',
      threatName: 'old.exe',
      classification: 'PUA',
      severity: 'Critical',
      processName: 'cmd.exe',
      filePath: 'C:\\old.exe',
      status: 'active',
      detectedAt: '2026-01-01T00:00:00Z',
      createdAt: '2026-01-02T00:00:00Z',
      resolvedAt: '2026-01-03T00:00:00Z',
      mitreTactics: ['T1059'],
    })).toMatchObject({
      id: 't2',
      agentId: 'agent-2',
      threatName: 'old.exe',
      classification: 'PUA',
      threatSeverity: 'critical',
      processName: 'cmd.exe',
      filePath: 'C:\\old.exe',
      mitigationStatus: 'active',
      detectedAt: '2026-01-01T00:00:00Z',
      resolvedAt: '2026-01-03T00:00:00Z',
      mitreTechniques: ['T1059'],
    });
  });

  it('never takes an array or an object as text', async () => {
    const threat = await readThreat({
      id: 't3',
      agentRealtimeInfo: { agentId: { id: 'x' } },
      threatName: ['a'],
      mitigationStatus: [{ action: 'quarantine' }],
      threatInfo: { classification: ['Malware'], mitigationStatus: { a: 1 }, confidenceLevel: ['malicious'] },
    });
    expect(threat).toMatchObject({
      agentId: null, threatName: null, classification: null, mitigationStatus: null, threatSeverity: null,
    });
  });

  it.each([
    ['malicious', 'high'],
    ['Suspicious', 'medium'],
    ['n/a', 'unknown'],
  ])('reads the confidence "%s" as severity %s', async (confidenceLevel, severity) => {
    expect((await readThreat({ id: 't', threatInfo: { confidenceLevel } })).threatSeverity).toBe(severity);
  });

  it('prefers a severity the vendor did send over the confidence', async () => {
    expect((await readThreat({ id: 't', severity: 'low', threatInfo: { confidenceLevel: 'malicious' } })).threatSeverity)
      .toBe('low');
  });
});
