/**
 * #15501, with the real registry and schemas: the chat declaration and the agent
 * tool catalog no longer offer a CIS rollback, while the dispatch schema still
 * lets the value through, so an old approval reaches the handler's refusal
 * instead of a schema error.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolActionEnum } from './aiToolActions';
import { buildAgentToolCatalog } from './aiAgents/agentToolCatalog';
import { buildBreezeSdkTools } from './aiAgentSdkTools';
import { validateToolInput } from './aiToolSchemas';

const TOOL = 'apply_cis_remediation';
const CALL = { deviceId: '00000000-0000-4000-8000-000000000001', checkIds: ['1.1.1'] };

describe('CIS rollback on the tool surfaces', () => {
  it('the chat declaration offers only apply', () => {
    const declared = buildBreezeSdkTools(() => { throw new Error('handlers must not run'); }).find((t) => t.name === TOOL)!;
    const schema = z.toJSONSchema(z.object(declared.inputSchema as z.ZodRawShape), { io: 'input', unrepresentable: 'any' });
    expect(JSON.stringify([schema, declared.description])).not.toMatch(/roll\s?-?back/i);
  });

  it('the agent tool catalog offers only apply', () => {
    expect(toolActionEnum(TOOL)).toEqual(['apply']);
    const entry = buildAgentToolCatalog().tools.find((t) => t.name === TOOL)!;
    expect(JSON.stringify(entry)).not.toMatch(/rollback/i);
    expect(entry.operations).toHaveLength(1);
  });

  it('the dispatch schema still accepts rollback and refuses an unknown action', () => {
    expect(validateToolInput(TOOL, { ...CALL, action: 'rollback' }).success).toBe(true);
    expect(validateToolInput(TOOL, { ...CALL, action: 'apply' }).success).toBe(true);
    expect(validateToolInput(TOOL, { ...CALL, action: 'undo' }).success).toBe(false);
  });
});
