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

describe('deprecated alias of a hidden tool', () => {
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
