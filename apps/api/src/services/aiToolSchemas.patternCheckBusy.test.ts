import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toolInputSchemas, validateToolInput } from './aiToolSchemas';

// A pattern check refused only because the shared per-turn probe budget was
// spent says nothing about the input; the tool preflight answers "busy, try
// again" for it instead of "Invalid input".
const TOOL = '__test_pattern_check_busy';
const busyIssue = (ctx: z.RefinementCtx) => ctx.addIssue({
  code: 'custom',
  message: 'regex must compile and pass pattern-complexity checks',
  params: { patternCheck: 'pattern_check_budget_exceeded' },
});

afterEach(() => { delete toolInputSchemas[TOOL]; });

describe('validateToolInput: a spent pattern-check budget', () => {
  it('is reported as busy and retryable, not as invalid input', () => {
    toolInputSchemas[TOOL] = z.object({ regex: z.string().superRefine((_v, ctx) => busyIssue(ctx)) }).strict();
    const result = validateToolInput(TOOL, { regex: 'a+' });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).not.toMatch(/^Invalid input/);
    expect(result.error).toMatch(/busy/i);
    expect(result.error).toMatch(/try again/i);
  });

  it('stays invalid input when any other issue comes with it', () => {
    toolInputSchemas[TOOL] = z.object({
      regex: z.string().superRefine((_v, ctx) => busyIssue(ctx)),
      count: z.number(),
    }).strict();
    const result = validateToolInput(TOOL, { regex: 'a+', count: 'x' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/^Invalid input/);
  });
});
