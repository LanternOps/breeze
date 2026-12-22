/**
 * Feature maturity registry: a hidden feature's tool called by a deprecated alias (directly or
 * through call_tool) answers exactly like a name no registry knows, echoing the submitted name.
 * Naming the canonical tool would confirm that the hidden tool exists.
 *
 * No hidden feature owns a tool yet, so a fixture index maps the canonical target of a real
 * alias (`get_fleet_status` → `get_invite_funnel`) to `asset_circuits`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/env', async (orig) => (await import('./__tests__/mcpServerToolList.testHarness')).envMock(orig as never));
vi.mock('../middleware/apiKeyAuth', async () => (await import('./__tests__/mcpServerToolList.testHarness')).apiKeyAuthMock());
vi.mock('../middleware/bearerTokenAuth', async () => (await import('./__tests__/mcpServerToolList.testHarness')).bearerMock());
vi.mock('../db', async (orig) => (await import('./__tests__/mcpServerToolList.testHarness')).dbMock(orig as never));
vi.mock('../services/permissions', async (orig) => (await import('./__tests__/mcpServerToolList.testHarness')).permissionsMock(orig as never));
vi.mock('../services/aiTools', async (orig) => (await import('./__tests__/mcpServerToolList.testHarness')).aiToolsMock(orig as never));
vi.mock('../services/aiGuardrails', async (orig) => (await import('./__tests__/mcpServerToolList.testHarness')).guardrailsMock(orig as never));
vi.mock('../services/auditEvents', async () => (await import('./__tests__/mcpServerToolList.testHarness')).auditMock());
vi.mock('../services/toolSources/resolver', async () => (await import('./__tests__/mcpServerToolList.testHarness')).resolverMock());
vi.mock('../services/flows/mcpFlowTools', async () => (await import('./__tests__/mcpServerToolList.testHarness')).flowToolsMock());
vi.mock('./mcpExecutionOrg', async () => (await import('./__tests__/mcpServerToolList.testHarness')).executionOrgMock());
vi.mock('../services/redis', async () => (await import('./__tests__/mcpServerToolList.testHarness')).redisMock());
vi.mock('../services/mcpToolExecutionLedger', async () => (await import('./__tests__/mcpServerToolList.testHarness')).ledgerMock());
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../modules/mcpInvites', () => ({ initMcpBootstrap: () => ({ unauthTools: [], authTools: [] }) }));

import { mcpServerRoutes } from './mcpServer';
import { createMcpHarness, harnessState, resetHarnessState } from './__tests__/mcpServerToolList.testHarness';
import { _setAiToolFeatureIndexForTest } from '../services/aiToolEnvGates';
import { resolveDeprecatedToolAlias } from '../services/aiToolAliases';

const mcp = createMcpHarness(mcpServerRoutes, harnessState.writeAuditEvent);
const ALIAS = 'get_fleet_status';
const CANONICAL = 'get_invite_funnel';
const wrap = (name: string) => ({ name: 'call_tool', arguments: { name, arguments: {} } });

beforeEach(() => {
  resetHarnessState();
  harnessState.realRegistry = true;
  process.env.MCP_STATELESS_ENABLED = 'true';
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
  _setAiToolFeatureIndexForTest(new Map([[CANONICAL, 'asset_circuits']]));
});
afterEach(() => {
  _setAiToolFeatureIndexForTest(null);
  vi.unstubAllEnvs();
  delete process.env.MCP_STATELESS_ENABLED;
});

const auditDetails = (res: { requestAudits: Array<Record<string, any>> }) => {
  expect(res.requestAudits).toHaveLength(1);
  return res.requestAudits[0]!.details as Record<string, unknown>;
};

describe('deprecated alias of a hidden tool', () => {
  it('uses a real alias (guards the fixture: a removed alias would make these tests vacuous)', () => {
    expect(resolveDeprecatedToolAlias(ALIAS)).toBe(CANONICAL);
  });

  it('call_tool writes the same audit names as for an unknown name (no canonical name recorded)', async () => {
    const hidden = auditDetails(await mcp.legacy('tools/call', wrap(ALIAS)));
    const unknown = auditDetails(await mcp.legacy('tools/call', wrap('no_such_tool_x')));
    expect(hidden).not.toHaveProperty('requestedToolName');
    expect(JSON.stringify(hidden)).not.toContain(CANONICAL);
    expect(hidden.toolName).toBe(ALIAS);
    expect(Object.keys(hidden).sort()).toEqual(Object.keys(unknown).sort());
  });

  it('dispatches as the canonical tool when the feature is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    await mcp.legacy('tools/call', { name: ALIAS, arguments: {} });
    expect(harnessState.executeTool).toHaveBeenCalled();
    expect(vi.mocked(harnessState.executeTool).mock.calls[0]![0]).toBe(CANONICAL);
  });

  it('direct tools/call answers like an unknown name, echoing the alias', async () => {
    const res = await mcp.legacy('tools/call', { name: ALIAS, arguments: {} });
    expect(res.body.error).toEqual({ code: -32602, message: `Unknown tool: ${ALIAS}` });
    expect(harnessState.executeTool).not.toHaveBeenCalled();
  });

  it('call_tool answers like an unknown name, echoing the alias', async () => {
    const res = await mcp.legacy('tools/call', wrap(ALIAS));
    expect(res.body.error).toEqual({ code: -32602, message: `Unknown tool: ${ALIAS}` });
    expect(harnessState.executeTool).not.toHaveBeenCalled();
  });

  it('matches the answer for a name no registry knows (differs only in the name)', async () => {
    const hidden = await mcp.legacy('tools/call', { name: ALIAS, arguments: {} });
    const unknown = await mcp.legacy('tools/call', { name: 'no_such_tool_x', arguments: {} });
    expect(JSON.stringify(hidden.body).replaceAll(ALIAS, '<name>'))
      .toBe(JSON.stringify(unknown.body).replaceAll('no_such_tool_x', '<name>'));
  });
});
