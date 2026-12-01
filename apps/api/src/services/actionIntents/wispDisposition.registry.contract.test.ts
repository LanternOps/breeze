/**
 * #12956 W02 review (A2, B5) — CONTRACT over the tool registry: no Wisp
 * attempt that may have sent a device command is recorded `completed` unless
 * an agent said so.
 *
 * A Wisp proposal is scoped to a device only for a tool whose device arguments
 * are its complete target (`DEVICE_COMPLETE_TARGET_TOOLS`: the finalizer's
 * `resolveProposalDeviceTarget` refuses any other device tool as
 * `target_indirect`, and `createActionIntent` refuses a device scope on one
 * as `wisp_target_indirect`). Every such tool is in
 * `WISP_DEVICE_COMMAND_REPORTING_TOOLS`, so a release that returned with no
 * device-command report is never `completed`; and for EVERY tool a report,
 * when one was made (the shared command path makes it), decides the outcome.
 */
import { describe, expect, it } from 'vitest';
import { aiTools } from '../aiTools';
import { DEVICE_COMPLETE_TARGET_TOOLS } from './intentApprovers';
import { classifyWispDisposition, WISP_DEVICE_COMMAND_REPORTING_TOOLS } from './wispDisposition';
import type { DeviceCommandReport } from '../commandQueue';

const NOT_COMPLETED = (toolName: string, report: DeviceCommandReport | null, returnedError = false) =>
  classifyWispDisposition({ kind: 'tool_returned', toolName, report, returnedError });

describe('Wisp disposition — the tool registry (review A2, B5)', () => {
  it('the device tools a Wisp intent can scope to are exactly the tools classified as sending device commands', () => {
    expect([...WISP_DEVICE_COMMAND_REPORTING_TOOLS].sort()).toEqual([...DEVICE_COMPLETE_TARGET_TOOLS].sort());
  });

  it('every one of them is a registered device tool that can be proposed (tier 2 or above, with device arguments)', () => {
    for (const name of DEVICE_COMPLETE_TARGET_TOOLS) {
      const tool = aiTools.get(name);
      expect(tool, name).toBeDefined();
      expect(tool!.deviceArgs?.length ?? 0, `${name} names its device`).toBeGreaterThan(0);
      expect(tool!.tier, `${name} tier`).toBeGreaterThanOrEqual(2);
    }
  });

  it('a returned call of any of them with NO report is failed / indeterminate, never completed', () => {
    for (const name of WISP_DEVICE_COMMAND_REPORTING_TOOLS) {
      expect(NOT_COMPLETED(name, null, false), name).toEqual({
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
    for (const name of others) expect(WISP_DEVICE_COMMAND_REPORTING_TOOLS.has(name), name).toBe(false);
  });
});
