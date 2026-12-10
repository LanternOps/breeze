import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  requestToolMock,
  applyDlpMock,
  writeAuditEventMock,
  messagesValuesMock,
  executionsValuesMock,
  dbInsertMock,
  getOrgPolicyMock,
  withDbAccessContextMock,
} = vi.hoisted(() => {
  const messagesValues = vi.fn(() => Promise.resolve());
  const executionsValues = vi.fn(() => Promise.resolve());
  return {
    requestToolMock: vi.fn(),
    applyDlpMock: vi.fn(),
    writeAuditEventMock: vi.fn(),
    messagesValuesMock: messagesValues,
    executionsValuesMock: executionsValues,
    // First insert per handler call = ai_messages, second = ai_tool_executions
    dbInsertMock: vi.fn(),
    getOrgPolicyMock: vi.fn(),
    withDbAccessContextMock: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  };
});

vi.mock('./clientAiToolBridge', () => ({
  requestClientToolExecution: requestToolMock,
}));
vi.mock('./clientAiDlp', () => ({ applyDlp: applyDlpMock }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: (s: { ip?: string; userAgent?: string }) => ({
    req: { header: () => s.userAgent },
  }),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./clientAiPolicy', () => ({ getOrgPolicy: getOrgPolicyMock }));
vi.mock('../db', () => ({
  db: { insert: dbInsertMock },
  withDbAccessContext: withDbAccessContextMock,
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

import { makeClientToolHandler } from './clientAiTools';
import type { ActiveSession } from './streamingSessionManager';

const ORG = '0c0c0c0c-1111-4222-8333-444455556666';
const CLIENT_USER = 'beefbeef-1111-4222-8333-444455556666';
const SESSION_ID = 'a1a1a1a1-1111-4222-8333-444455556666';

function makeSession(overrides: Partial<{ clientWriteMode: 'readonly' | 'readwrite'; queue: string[] }> = {}) {
  const publish = vi.fn();
  const session = {
    breezeSessionId: SESSION_ID,
    orgId: ORG,
    eventBus: { publish },
    toolUseIdQueue: overrides.queue ?? ['toolu_abc123'],
    auditSnapshot: { ip: '203.0.113.7', userAgent: 'office-addin' },
    auth: { user: { id: CLIENT_USER, email: 'finance.user@contoso.com' } },
    clientWriteMode: overrides.clientWriteMode ?? 'readwrite',
    clientDlpConfig: {},
  } as unknown as ActiveSession;
  return { session, publish };
}

function passthroughDlp() {
  applyDlpMock.mockImplementation(
    async (input: { text?: string; cells?: unknown[][] }) => ({
      action: 'allow',
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.cells !== undefined ? { cells: input.cells.map((r) => [...r]) } : {}),
      redactions: [],
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  let call = 0;
  dbInsertMock.mockImplementation(() => {
    call++;
    return { values: call % 2 === 1 ? messagesValuesMock : executionsValuesMock };
  });
  passthroughDlp();
  getOrgPolicyMock.mockResolvedValue({ writeApproval: 'ask' });
});

describe('makeClientToolHandler — readonly write-mode gate', () => {
  it('rejects mutating tools server-side without calling the bridge, audits tool_reject', async () => {
    const { session, publish } = makeSession({ clientWriteMode: 'readonly' });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);

    const result = await handler({ address: 'A1', cells: [[1]] });

    expect(result.isError).toBe(true);
    expect(requestToolMock).not.toHaveBeenCalled();
    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected' }));
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai.client_session.tool_reject',
        result: 'denied',
        actorType: 'user',
        actorId: CLIENT_USER,
        orgId: ORG,
        details: expect.objectContaining({ principalType: 'portal_user', reason: 'readonly_policy' }),
      }),
    );
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'tool_completed', status: 'rejected', toolName: 'write_range' }),
    );
  });

  it('still allows read tools under readonly', async () => {
    const { session } = makeSession({ clientWriteMode: 'readonly' });
    requestToolMock.mockResolvedValue({ status: 'success', output: { cells: [['x']] } });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);
    const result = await handler({ address: 'A1' });
    expect(result.isError).toBeFalsy();
    expect(requestToolMock).toHaveBeenCalled();
  });
});

describe('makeClientToolHandler — write approval read when a write is requested', () => {
  it('reads the org write approval at the moment a write is requested, not the value cached on the session', async () => {
    const { session } = makeSession();
    (session as { clientWriteApproval?: string }).clientWriteApproval = 'allow_auto';
    getOrgPolicyMock.mockResolvedValue({ writeApproval: 'ask' });
    let approvalAtRequest: unknown;
    requestToolMock.mockImplementation(async (s: { clientWriteApproval?: string }) => {
      approvalAtRequest = s.clientWriteApproval;
      return { status: 'success', output: { written: true } };
    });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);

    await handler({ address: 'A1', cells: [[1]] });

    expect(getOrgPolicyMock).toHaveBeenCalledWith(ORG);
    expect(withDbAccessContextMock).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG] }),
      expect.any(Function),
    );
    expect(approvalAtRequest).toBe('ask');
  });

  it('keeps allow_auto when the org still allows it', async () => {
    const { session } = makeSession();
    (session as { clientWriteApproval?: string }).clientWriteApproval = 'allow_auto';
    getOrgPolicyMock.mockResolvedValue({ writeApproval: 'allow_auto' });
    let approvalAtRequest: unknown;
    requestToolMock.mockImplementation(async (s: { clientWriteApproval?: string }) => {
      approvalAtRequest = s.clientWriteApproval;
      return { status: 'success', output: { written: true } };
    });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);
    await handler({ address: 'A1', cells: [[1]] });
    expect(approvalAtRequest).toBe('allow_auto');
  });

  it('reports ask when the policy read fails', async () => {
    const { session } = makeSession();
    (session as { clientWriteApproval?: string }).clientWriteApproval = 'allow_auto';
    getOrgPolicyMock.mockRejectedValue(new Error('db down'));
    let approvalAtRequest: unknown;
    requestToolMock.mockImplementation(async (s: { clientWriteApproval?: string }) => {
      approvalAtRequest = s.clientWriteApproval;
      return { status: 'success', output: { written: true } };
    });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);
    await handler({ address: 'A1', cells: [[1]] });
    expect(approvalAtRequest).toBe('ask');
  });

  it('does not read the policy for a read tool', async () => {
    const { session } = makeSession();
    requestToolMock.mockResolvedValue({ status: 'success', output: { cells: [['x']] } });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);
    await handler({ address: 'A1' });
    expect(getOrgPolicyMock).not.toHaveBeenCalled();
  });
});

describe('makeClientToolHandler — success path', () => {
  it('redacts sensitive tool input before writing the execution ledger', async () => {
    const { session } = makeSession();
    requestToolMock.mockResolvedValue({ status: 'success', output: { cells: [['ok']] } });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);

    await handler({
      address: 'A1',
      providerConfig: { accessKey: 'synthetic-access', secretKey: 'synthetic-secret' },
    } as never);

    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      toolInput: {
        address: 'A1',
        providerConfig: { accessKey: '[REDACTED]', secretKey: '[REDACTED]' },
      },
    }));
  });

  it('round-trips through the bridge with the FIFO toolUseId, persists redacted output, audits, publishes tool_completed', async () => {
    const { session, publish } = makeSession({ queue: ['toolu_real'] });
    requestToolMock.mockResolvedValue({ status: 'success', output: { address: 'A1:B1', cells: [['v1', 'v2']] } });
    applyDlpMock.mockImplementation(async (input: { text?: string; cells?: unknown[][] }) => {
      if (input.cells) {
        return {
          action: 'allow',
          cells: [['[REDACTED:creditCard]', 'v2']],
          redactions: [{ rule: 'creditCard', count: 1, location: 'cell[0][0]' }],
        };
      }
      return { action: 'allow', text: input.text, redactions: [] };
    });

    const handler = makeClientToolHandler('excel', 'read_range', () => session);
    const result = await handler({ address: 'A1:B1' });

    expect(requestToolMock).toHaveBeenCalledWith(session, 'toolu_real', 'read_range', { address: 'A1:B1' }, false);

    // Persisted form is the REDACTED form, with redactions in content_blocks
    expect(messagesValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID,
      role: 'tool_result',
      toolUseId: 'toolu_real',
      toolName: 'read_range',
      toolOutput: expect.objectContaining({ cells: [['[REDACTED:creditCard]', 'v2']] }),
      contentBlocks: [
        { type: 'dlp_redactions', redactions: [{ rule: 'creditCard', count: 1, location: 'cell[0][0]' }] },
      ],
    }));
    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'ai.client_session.tool_execute', result: 'success' }),
    );
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool_completed', status: 'success' }));

    // The model sees the redacted form
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain('[REDACTED:creditCard]');
    expect(result.content[0]!.text).not.toContain('v1');
  });

  it('mints a toolUseId when the FIFO queue is empty', async () => {
    const { session } = makeSession({ queue: [] });
    requestToolMock.mockResolvedValue({ status: 'success', output: { ok: true } });
    const handler = makeClientToolHandler('excel', 'read_selection', () => session);
    await handler({});
    const usedId = requestToolMock.mock.calls[0]![1] as string;
    expect(usedId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('uses the SDK tool_use id from extra._meta, not the queue head (#7931)', async () => {
    // Another call is pending ahead of this one: positional pairing would have
    // handed this call toolu_other.
    const { session } = makeSession({ queue: ['toolu_other'] });
    requestToolMock.mockResolvedValue({ status: 'success', output: { ok: true } });
    const handler = makeClientToolHandler('excel', 'read_selection', () => session);
    await handler({}, { _meta: { 'claudecode/toolUseId': 'toolu_sdk_own' } });
    expect(requestToolMock.mock.calls[0]![1]).toBe('toolu_sdk_own');
    expect(messagesValuesMock).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'toolu_sdk_own' }));
    // The other call is still pending for its own result / the dropped-call fallback.
    expect(session.toolUseIdQueue).toEqual(['toolu_other']);
  });
});

describe('makeClientToolHandler — DLP block on tool output', () => {
  it('returns a block-reason error tool_result and never persists the raw payload', async () => {
    const { session, publish } = makeSession();
    requestToolMock.mockResolvedValue({ status: 'success', output: { cells: [['4111111111111111']] } });
    applyDlpMock.mockResolvedValue({
      action: 'block',
      blockReason: 'dlp_blocked:creditCard',
      redactions: [{ rule: 'creditCard', count: 1, location: 'cell[0][0]' }],
    });

    const handler = makeClientToolHandler('excel', 'read_range', () => session);
    const result = await handler({ address: 'A1' });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('dlp_blocked:creditCard');
    expect(JSON.stringify(messagesValuesMock.mock.calls)).not.toContain('4111111111111111');
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'tool_completed', status: 'error', blockReason: 'dlp_blocked:creditCard' }),
    );
  });
});

describe('makeClientToolHandler — rejection and timeout results', () => {
  it('user rejection → rejected execution + tool_reject audit + isError result', async () => {
    const { session, publish } = makeSession();
    requestToolMock.mockResolvedValue({ status: 'rejected', output: null });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);

    const result = await handler({ address: 'A1', cells: [[1]] });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('rejected');
    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected' }));
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai.client_session.tool_reject',
        details: expect.objectContaining({ reason: 'user_rejected' }),
      }),
    );
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool_completed', status: 'rejected' }));
  });

  it('timeout → failed execution + failure audit + timeout tool_completed', async () => {
    const { session, publish } = makeSession();
    requestToolMock.mockResolvedValue({
      status: 'timeout',
      output: { error: "Tool 'read_range' timed out after 60s — the user may have closed the document or not responded to the approval prompt." },
    });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);

    const result = await handler({ address: 'A1' });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('timed out');
    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'ai.client_session.tool_execute', result: 'failure' }),
    );
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool_completed', status: 'timeout' }));
  });
});

describe('makeClientToolHandler — DLP on error and timeout text', () => {
  const CARD = '4111111111111111';
  function redactCardsInText() {
    applyDlpMock.mockImplementation(async (input: { text?: string; cells?: unknown[][] }) => {
      if (input.text !== undefined && input.text.includes(CARD)) {
        return {
          action: 'allow',
          text: input.text.split(CARD).join('[REDACTED:creditCard]'),
          redactions: [{ rule: 'creditCard', count: 1, location: 'text' }],
        };
      }
      return { action: 'allow', ...(input.text !== undefined ? { text: input.text } : {}), redactions: [] };
    });
  }

  it('redacts a secret pattern in add-in error text before it is stored or returned to the model', async () => {
    const { session, publish } = makeSession();
    redactCardsInText();
    requestToolMock.mockResolvedValue({ status: 'error', output: { error: `Cannot parse value ${CARD} in B2` } });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);

    const result = await handler({ address: 'B2', cells: [[1]] });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('[REDACTED:creditCard]');
    expect(result.content[0]!.text).not.toContain(CARD);
    expect(JSON.stringify(messagesValuesMock.mock.calls)).not.toContain(CARD);
    expect(JSON.stringify(executionsValuesMock.mock.calls)).not.toContain(CARD);
    expect(messagesValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      contentBlocks: [{ type: 'dlp_redactions', redactions: [{ rule: 'creditCard', count: 1, location: 'text' }] }],
    }));
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tool_completed', status: 'error', redactions: [{ rule: 'creditCard', count: 1, location: 'text' }],
    }));
  });

  it('redacts a secret pattern in timeout text', async () => {
    const { session } = makeSession();
    redactCardsInText();
    requestToolMock.mockResolvedValue({ status: 'timeout', output: `timed out while reading ${CARD}` });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);

    const result = await handler({ address: 'A1' });

    expect(result.content[0]!.text).not.toContain(CARD);
    expect(JSON.stringify(messagesValuesMock.mock.calls)).not.toContain(CARD);
    expect(JSON.stringify(executionsValuesMock.mock.calls)).not.toContain(CARD);
  });

  it('replaces error text the policy blocks with the block notice and never stores the raw text', async () => {
    const { session, publish } = makeSession();
    requestToolMock.mockResolvedValue({ status: 'error', output: { error: `bad value ${CARD}` } });
    applyDlpMock.mockResolvedValue({
      action: 'block',
      blockReason: 'dlp_blocked:creditCard',
      redactions: [{ rule: 'creditCard', count: 1, location: 'text' }],
    });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);

    const result = await handler({ address: 'A1' });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('dlp_blocked:creditCard');
    expect(result.content[0]!.text).not.toContain(CARD);
    expect(JSON.stringify(messagesValuesMock.mock.calls)).not.toContain(CARD);
    expect(JSON.stringify(executionsValuesMock.mock.calls)).not.toContain(CARD);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tool_completed', status: 'error', blockReason: 'dlp_blocked:creditCard',
    }));
  });

  it('scans the error text as written, so a rule naming quotes or a line break still matches', async () => {
    const { session } = makeSession();
    // A tenant literal containing a quote and a newline. JSON-escaping the
    // error (" -> \", newline -> \n) would hide it from a literal rule.
    const SECRET = 'Project "Falcon"\nbudget';
    applyDlpMock.mockImplementation(async (input: { text?: string }) => {
      if (input.text !== undefined && input.text.includes(SECRET)) {
        return {
          action: 'allow',
          text: input.text.split(SECRET).join('[REDACTED:codename]'),
          redactions: [{ rule: 'codename', count: 1, location: 'text' }],
        };
      }
      return { action: 'allow', ...(input.text !== undefined ? { text: input.text } : {}), redactions: [] };
    });
    requestToolMock.mockResolvedValue({ status: 'error', output: { error: `Cannot write ${SECRET} to B2` } });
    const handler = makeClientToolHandler('excel', 'write_range', () => session);

    const result = await handler({ address: 'B2', cells: [[1]] });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ error: 'Cannot write [REDACTED:codename] to B2' });
    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', errorMessage: 'Cannot write [REDACTED:codename] to B2',
    }));
    expect(JSON.stringify(messagesValuesMock.mock.calls)).not.toContain('Falcon');
  });

  it('leaves ordinary error text unchanged (honest path)', async () => {
    const { session } = makeSession();
    requestToolMock.mockResolvedValue({ status: 'error', output: { error: 'Sheet "Q4" does not exist' } });
    const handler = makeClientToolHandler('excel', 'read_range', () => session);

    const result = await handler({ address: 'Q4!A1' });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ error: 'Sheet "Q4" does not exist' });
    expect(executionsValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', errorMessage: 'Sheet "Q4" does not exist',
    }));
  });
});
