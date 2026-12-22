/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — registration of the
 * `ticket_ai_reply` approval carrier across the registries. REAL registries,
 * no mocks except the DB (the inert release must write nothing).
 *
 * The carrier is human-only (never declared to chat, Helper, MCP or agents),
 * supervised Tier 3, RBAC tickets:write, and only createTicketReplyIntent
 * mints it. W07 made its release handler delegate to releaseTicketReply.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ dbInsert: vi.fn(), dbUpdate: vi.fn(), dbExecute: vi.fn(), releaseTicketReply: vi.fn() }));
// W07 (#4176): the release handler delegates to releaseTicketReply.
vi.mock('./ticketReply/releaseReply', () => ({ releaseTicketReply: h.releaseTicketReply }));
vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return { ...actual, db: new Proxy(actual.db, {
    get(target, prop, receiver) {
      if (prop === 'insert') return h.dbInsert;
      if (prop === 'update') return h.dbUpdate;
      if (prop === 'execute') return h.dbExecute;
      return Reflect.get(target, prop, receiver);
    },
  }) };
});

import { TICKET_REPLY_INTENT_ACTION } from '@breeze/shared';
import { aiTools } from './aiTools';
import { TOOL_TIERS } from './aiAgentSdkTools';
import { buildApprovalDescription, checkAgentGuardrails, TIER3_SUPERVISED_TOOLS, TOOL_PERMISSIONS } from './aiGuardrails';
import { AGENT_COORDINATOR_CARRIER_TOOLS, AGENT_HUMAN_ONLY_TOOLS, HUMAN_ONLY_TOOLS } from './aiToolExposure';
import { ticketReplyIntentSchema, toolInputSchemas } from './aiToolSchemas';
import { TOOL_CAPABILITY } from './aiAgents/agentToolCatalog';
import { POLICY_DECIDABLE_TIER3 } from './actionIntents/policyDecidableKeys';
import type { AuthContext } from '../middleware/auth';

beforeEach(() => {
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  h.dbInsert.mockReset();
  h.dbUpdate.mockReset();
  h.dbExecute.mockReset();
});

const SDK_SRC = readFileSync(join(__dirname, 'aiAgentSdkTools.ts'), 'utf8');
const TOOL = TICKET_REPLY_INTENT_ACTION;

const agentPolicy = {
  enabled: true, mode: 'shadow' as const, toolAllowlist: [] as string[],
  protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
  deviceId: null, deviceSiteId: null,
};

const valid = {
  ticketId: '6f1c2b1e-8a4d-4c8e-9a51-1e2f3a4b5c6d',
  replyClass: 'info_request',
  recipientEmail: 'req@example.test',
  contentDigest: 'a3943dab6b1f391c4399f871de13f8e151926bb1c8e85e0c58fc80420bb3142c',
  disclosureVersion: '1',
  promptVersion: 'p-1',
};

describe('ticket_ai_reply (reply approval carrier)', () => {
  it('is a human-only, supervised Tier-3 carrier, never declared, mapped to tickets:write', () => {
    expect(TOOL).toBe('ticket_ai_reply');
    expect(aiTools.get(TOOL)?.tier).toBe(3);
    expect(aiTools.get(TOOL)?.deviceArgs).toEqual([]);
    expect(HUMAN_ONLY_TOOLS.has(TOOL)).toBe(true);
    expect(AGENT_COORDINATOR_CARRIER_TOOLS.has(TOOL)).toBe(true);
    expect(AGENT_HUMAN_ONLY_TOOLS.has(TOOL)).toBe(false);
    expect(TIER3_SUPERVISED_TOOLS.has(TOOL)).toBe(true);
    expect(TOOL_TIERS[TOOL as keyof typeof TOOL_TIERS]).toBeUndefined();
    expect(SDK_SRC).not.toContain(`tool('${TOOL}'`);
    expect(TOOL_PERMISSIONS[TOOL]).toEqual({ resource: 'tickets', action: 'write' });
    expect(TOOL_CAPABILITY[TOOL]).toBe('tickets');
    expect(toolInputSchemas[TOOL]).toBe(ticketReplyIntentSchema);
  });

  it.each(['shadow', 'act'] as const)('a ticket run may raise it (propose, never act) in %s mode', (mode) => {
    const verdict = checkAgentGuardrails(TOOL, {}, { ...agentPolicy, mode });
    expect(verdict.disposition, verdict.reason).toBe('propose');
  });

  it('never bypasses the kill switch, mode off or a disabled agent', () => {
    expect(checkAgentGuardrails(TOOL, {}, { ...agentPolicy, mode: 'off' }).disposition).toBe('deny');
    expect(checkAgentGuardrails(TOOL, {}, { ...agentPolicy, enabled: false }).disposition).toBe('deny');
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'false');
    expect(checkAgentGuardrails(TOOL, {}, agentPolicy).disposition).toBe('deny');
  });

  it('the schema accepts the W00 C8 arguments and lowercases the recipient', () => {
    const parsed = ticketReplyIntentSchema.safeParse({ ...valid, recipientEmail: ' Req@Example.TEST ', templateVersion: 't-1' });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.recipientEmail).toBe('req@example.test');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an extra key', { ...valid, content: 'x' }],
    ['an upper-case digest', { ...valid, contentDigest: 'A'.repeat(64) }],
    ['a short digest', { ...valid, contentDigest: 'a'.repeat(63) }],
    ['an unknown reply class', { ...valid, replyClass: 'apology' }],
    ['a non-uuid ticket', { ...valid, ticketId: 'ticket-1' }],
    ['an empty disclosure version', { ...valid, disclosureVersion: '' }],
    ['a 65-char prompt version', { ...valid, promptVersion: 'p'.repeat(65) }],
    ['a missing prompt version', { ...valid, promptVersion: undefined }],
    ['a bad recipient', { ...valid, recipientEmail: 'not-an-email' }],
  ])('the schema refuses %s', (_n, input) => {
    expect(ticketReplyIntentSchema.safeParse(input).success).toBe(false);
  });

  it('the release handler delegates to releaseTicketReply with the intent being released (W07)', async () => {
    h.releaseTicketReply.mockResolvedValue(JSON.stringify({ sent: true, commentId: 'c-1' }));
    const out = await aiTools.get(TOOL)!.handler(valid, {} as AuthContext, { actionIntentId: 'intent-1' });
    expect(h.releaseTicketReply).toHaveBeenCalledWith('intent-1');
    expect(JSON.parse(out)).toEqual({ sent: true, commentId: 'c-1' });
  });

  it('without the release context bag the handler refuses and writes nothing', async () => {
    h.releaseTicketReply.mockReset();
    const out = JSON.parse(await aiTools.get(TOOL)!.handler(valid, {} as AuthContext));
    expect(out.error).toMatch(/^reply_intent_invalid:/);
    expect(h.releaseTicketReply).not.toHaveBeenCalled();
    expect(h.dbInsert).not.toHaveBeenCalled();
    expect(h.dbUpdate).not.toHaveBeenCalled();
    expect(h.dbExecute).not.toHaveBeenCalled();
  });

  it('is not policy-decidable (W08 adds its own graduated path)', () => {
    expect(POLICY_DECIDABLE_TIER3.some((e) => e.toolName === TOOL)).toBe(false);
  });

  it('the approval headline names the class and the recipient', () => {
    expect(buildApprovalDescription(TOOL, undefined, valid)).toContain('Send an AI reply (info_request) to req@example.test');
  });
});
