/**
 * #12956 W02 review (A2, B5) — CONTRACT over the tool registry: no Wisp
 * attempt whose tool waits for a device's answer is recorded `completed`
 * unless an agent said so, and every device tool a Wisp proposal may carry
 * has exactly one kind.
 *
 * A Wisp proposal is scoped to a device only for a tool whose device arguments
 * are its complete target (`DEVICE_COMPLETE_TARGET_TOOLS`: the finalizer's
 * `resolveProposalDeviceTarget` refuses any other device tool as
 * `target_indirect`, and `createActionIntent` refuses a device scope on one
 * as `wisp_target_indirect`). Each such tool is in exactly one of:
 *  - `WISP_DEVICE_COMMAND_AWAITING_TOOLS` (sends a command and waits for its
 *    answer in the call): no report → `failed`/`indeterminate`;
 *  - `WISP_DEVICE_WORK_QUEUEING_TOOLS` (queues work and returns without
 *    waiting): no error → `completed`/`indeterminate`, an error →
 *    `failed`/`indeterminate`.
 * A new complete-target tool with no kind fails here. For EVERY tool a
 * report, when one was made (the shared command path makes it), decides.
 */
import { describe, expect, it } from 'vitest';
import { aiTools } from '../aiTools';
import { DEVICE_COMPLETE_TARGET_TOOLS } from './intentApprovers';
import {
  classifyWispDisposition,
  WISP_DEVICE_COMMAND_AWAITING_TOOLS,
  WISP_DEVICE_WORK_QUEUEING_TOOLS,
} from './wispDisposition';
import type { DeviceCommandReport } from '../commandQueue';

const NOT_COMPLETED = (toolName: string, report: DeviceCommandReport | null, returnedError = false) =>
  classifyWispDisposition({ kind: 'tool_returned', toolName, report, returnedError });

describe('Wisp disposition — the tool registry (review A2, B5)', () => {
  it('every device tool a Wisp intent can scope to has exactly one kind, and every classified tool is one of them', () => {
    for (const name of DEVICE_COMPLETE_TARGET_TOOLS) {
      const kinds = [WISP_DEVICE_COMMAND_AWAITING_TOOLS.has(name), WISP_DEVICE_WORK_QUEUEING_TOOLS.has(name)].filter(Boolean);
      expect(kinds.length, `${name} must be in exactly one of the two kinds`).toBe(1);
    }
    for (const name of [...WISP_DEVICE_COMMAND_AWAITING_TOOLS, ...WISP_DEVICE_WORK_QUEUEING_TOOLS]) {
      expect(DEVICE_COMPLETE_TARGET_TOOLS.has(name), `${name} is classified but not a complete-target tool`).toBe(true);
    }
    // Not vacuous: both kinds are populated.
    expect(WISP_DEVICE_COMMAND_AWAITING_TOOLS.size).toBeGreaterThan(0);
    expect(WISP_DEVICE_WORK_QUEUEING_TOOLS.size).toBeGreaterThan(0);
  });

  it('every one of them is a registered device tool that can be proposed (tier 2 or above, with device arguments)', () => {
    for (const name of DEVICE_COMPLETE_TARGET_TOOLS) {
      const tool = aiTools.get(name);
      expect(tool, name).toBeDefined();
      expect(tool!.deviceArgs?.length ?? 0, `${name} names its device`).toBeGreaterThan(0);
      expect(tool!.tier, `${name} tier`).toBeGreaterThanOrEqual(2);
    }
  });

  it('a tool that waits for the answer and returned with NO report is failed / indeterminate, never completed', () => {
    for (const name of WISP_DEVICE_COMMAND_AWAITING_TOOLS) {
      expect(NOT_COMPLETED(name, null, false), name).toEqual({
        disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error',
      });
    }
  });

  it('a tool that queues work is completed / indeterminate when it returned no error, failed / indeterminate when it did', () => {
    for (const name of WISP_DEVICE_WORK_QUEUEING_TOOLS) {
      expect(NOT_COMPLETED(name, null, false), name).toEqual({ disposition: 'indeterminate', status: 'completed' });
      expect(NOT_COMPLETED(name, null, true), name).toEqual({
        disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error',
      });
    }
  });

  it('for every registered tool, an agent failure in the report is failed / dispatched, whatever the string says', () => {
    const failedReport: DeviceCommandReport = { provenance: 'agent_result', status: 'failed', commandId: 'c1' };
    for (const name of aiTools.keys()) {
      expect(NOT_COMPLETED(name, failedReport, false), name).toEqual({
        disposition: 'dispatched', status: 'failed', errorCode: 'tool_returned_error',
      });
    }
  });

  it('for every registered tool, an ambiguous report is never completed', () => {
    for (const report of [
      { provenance: 'server_outcome', status: 'completed' },
      { provenance: 'agent_result', status: 'timeout' },
    ] as DeviceCommandReport[]) {
      for (const name of aiTools.keys()) {
        expect(NOT_COMPLETED(name, report, false), `${name} ${JSON.stringify(report)}`).toEqual({
          disposition: 'indeterminate', status: 'failed', errorCode: 'tool_returned_error',
        });
      }
    }
  });

  it('every other device tool (device arguments, not a complete target) is outside the Wisp device scope', () => {
    const others = [...aiTools.entries()]
      .filter(([name, tool]) => (tool.deviceArgs?.length ?? 0) > 0 && !DEVICE_COMPLETE_TARGET_TOOLS.has(name))
      .map(([name]) => name);
    // Not vacuous: the registry has such tools (manage_processes among them).
    expect(others).toContain('manage_processes');
    for (const name of others) {
      expect(WISP_DEVICE_COMMAND_AWAITING_TOOLS.has(name), name).toBe(false);
      expect(WISP_DEVICE_WORK_QUEUEING_TOOLS.has(name), name).toBe(false);
    }
  });
});
