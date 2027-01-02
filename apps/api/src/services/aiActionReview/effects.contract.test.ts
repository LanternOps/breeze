/**
 * The reviewed entries against the REAL tool registry, input schemas and
 * guardrails: an entry that names a tool, action or argument that no longer
 * exists, or a new argument nobody reviewed, fails here.
 */
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { checkGuardrails, TOOL_ACTION_INPUT_KEYS } from '../aiGuardrails';
import { toolActionEnum } from '../aiToolActions';
import { getToolDefinitions } from '../aiTools';
import { toolInputSchemas } from '../aiToolSchemas';
import {
  analysisParamsSchema,
  operatorRecipeParamsSchema,
  patchPlanParamsSchema,
  researchParamsSchema,
  sweepParamsSchema,
  troubleshootParamsSchema,
} from '../wisp/specialistLaunchers';
import { ALWAYS_ASKS, EFFECT_ENTRIES, alwaysAsksClassFor, effectEntryFor, type EffectEntry } from './effects';

const registered = new Set(getToolDefinitions().map((t) => t.name));
const label = (e: EffectEntry) => `${e.tool}${e.actions ? `.${e.actions.join('|')}` : ''}`;
const shapeOf = (schema: unknown): string[] => Object.keys((schema as z.ZodObject).shape);

/** The tools people approved in live use, each of which the trial must measure. */
const MEASURED_TOOLS = [
  'execute_command', 'file_operations', 'launch_specialist', 'manage_monitor_definitions', 'manage_patches',
  'manage_policy_feature_link', 'manage_services', 'registry_operations', 'remember', 'resolve_concern',
  'resolve_device_context', 'run_script', 'set_device_context',
];

describe('effect entries against the registry', () => {
  it('cover exactly the measured tools, every action of each, each action once', () => {
    expect([...new Set(EFFECT_ENTRIES.map((e) => e.tool))].sort()).toEqual(MEASURED_TOOLS);
    for (const tool of MEASURED_TOOLS) {
      const entries = EFFECT_ENTRIES.filter((e) => e.tool === tool);
      const real = toolActionEnum(tool);
      if (real === null) {
        expect(entries.map((e) => e.actions), tool).toEqual([null]);
      } else {
        const named = entries.flatMap((e) => [...(e.actions ?? ['(none)'])]);
        expect([...named].sort(), tool).toEqual([...real].sort());
      }
    }
  });

  it('every entry names a registered tool and a real action', () => {
    for (const e of EFFECT_ENTRIES) {
      expect(registered.has(e.tool), e.tool).toBe(true);
      for (const a of e.actions ?? []) expect(toolActionEnum(e.tool), label(e)).toContain(a);
    }
  });

  it('every always-asks call names a registered tool and a real action', () => {
    for (const [id, c] of Object.entries(ALWAYS_ASKS)) {
      for (const call of c.calls) {
        expect(registered.has(call.tool), `${id}: ${call.tool}`).toBe(true);
        for (const a of call.actions ?? []) expect(toolActionEnum(call.tool), `${id}: ${call.tool}.${a}`).toContain(a);
        if (call.when) expect(shapeOf(toolInputSchemas[call.tool]), `${id}: ${call.tool}`).toContain(call.when.arg);
      }
    }
  });

  it('every argument an entry names exists, and every argument a tool takes was reviewed', () => {
    for (const tool of MEASURED_TOOLS) {
      const key = TOOL_ACTION_INPUT_KEYS[tool] ?? 'action';
      const real = shapeOf(toolInputSchemas[tool]).filter((k) => k !== key).sort();
      const entries = EFFECT_ENTRIES.filter((e) => e.tool === tool);
      const named = new Set(entries.flatMap((e) => [...e.facts, ...e.agentText].map((p) => p.split('.')[0]!)));
      expect([...named].sort(), tool).toEqual(real);
      for (const e of entries) {
        const paths = [...e.facts, ...e.agentText];
        expect(new Set(paths).size, `${label(e)}: an argument listed twice`).toBe(paths.length);
        for (const p of e.target.paths) expect(e.facts, `${label(e)}: target ${p}`).toContain(p);
      }
    }
  });

  it('a specialist entry lists exactly the parameters its launcher accepts', () => {
    const schemas: Record<string, z.ZodType> = {
      sweep: sweepParamsSchema, analysis: analysisParamsSchema, operator_recipe: operatorRecipeParamsSchema,
      patch_plan: patchPlanParamsSchema, remediation_research: researchParamsSchema, device_troubleshooting: troubleshootParamsSchema,
    };
    for (const [kind, schema] of Object.entries(schemas)) {
      const e = effectEntryFor('launch_specialist', kind)!;
      const params = [...e.facts, ...e.agentText].filter((p) => p.startsWith('params.')).map((p) => p.slice('params.'.length)).sort();
      expect(params, kind).toEqual(shapeOf(schema).sort());
    }
  });
});

describe('eligible entries', () => {
  const eligible = EFFECT_ENTRIES.filter((e) => e.eligible);

  it('are exactly the two of spec §3.4 wave 2', () => {
    expect(eligible.map(label).sort()).toEqual(['launch_specialist.device_troubleshooting', 'resolve_device_context']);
  });

  it('resolve to a single target and do not depend on text the agent wrote', () => {
    for (const e of eligible) {
      expect(e.target.single, label(e)).toBe(true);
      expect(e.target.paths, label(e)).toHaveLength(1);
      expect(e.effectDependsOnAgentText, label(e)).toBe(false);
      expect(['low', 'medium'], label(e)).toContain(e.riskFloor);
    }
  });

  it('are in no always-asks class', () => {
    for (const e of eligible) {
      for (const a of e.actions ?? [null]) {
        expect(alwaysAsksClassFor(e.tool, a, {}), label(e)).toBeNull();
        for (const [id, c] of Object.entries(ALWAYS_ASKS)) {
          expect(c.calls.filter((call) => call.tool === e.tool && (call.actions === null || a === null || call.actions.includes(a))), `${id} names ${label(e)}`).toEqual([]);
        }
      }
    }
  });

  it('are not calls the guardrails rate above Tier 2', () => {
    for (const e of eligible) {
      const key = TOOL_ACTION_INPUT_KEYS[e.tool] ?? 'action';
      for (const a of e.actions ?? [null]) {
        const tier = checkGuardrails(e.tool, a === null ? {} : { [key]: a }).tier;
        expect(tier, label(e)).toBe(2);
      }
    }
  });
});

describe('every entry', () => {
  it('states its effect in one line, for a model to read', () => {
    for (const e of EFFECT_ENTRIES) {
      expect(e.effect.length, label(e)).toBeGreaterThan(20);
      expect(e.effect.length, label(e)).toBeLessThanOrEqual(400);
      expect(e.effect, label(e)).not.toMatch(/\n/);
    }
  });

  it('that asks for good is at least medium risk', () => {
    for (const e of EFFECT_ENTRIES) {
      for (const a of e.actions ?? [null]) {
        if (alwaysAsksClassFor(e.tool, a, {}) !== null) expect(e.riskFloor, label(e)).not.toBe('low');
      }
    }
  });
});
