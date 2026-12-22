import {
  capabilityState,
  entriesToSelection,
  isWithinCeiling,
  outcomeFor,
  selectionToEntries,
  unattendedBlockedBy,
  type AgentOutcomeContext,
  type AgentToolCatalogDto,
  type UnrecognisedReason,
} from '@breeze/shared';

// Task 13 (#5051 review) — the ONE outcome rule: this used to be a local
// copy byte-identical to `agentPreview.ts`'s server-side `resolveOutcome`.
// Re-exported so `CapabilityPicker.tsx` and this module's own test suite
// keep importing it from here unchanged. `unattendedBlockedBy` (#5048 QA)
// names the prerequisite an act-eligible operation is still missing — today
// only `run_script` without an authorized script — so the picker can say so.
export { outcomeFor, unattendedBlockedBy };
export type { AgentOutcomeContext };

// #13236 W2 (planning decision 6): the selection helpers moved to
// `packages/shared/src/utils/agentToolGrants.ts` so the API agents list and
// this picker compute "chosen in full" and "ungranted" with one
// implementation. Re-exported unchanged for the picker and its tests.
export { capabilityState, entriesToSelection, isWithinCeiling, selectionToEntries };
export type { UnrecognisedReason };

export type OperationOutcome = 'approval_request' | 'logged_proposal' | 'unattended';
export type AgentModeLike = 'off' | 'shadow' | 'act';

export interface SelectionState {
  selected: Set<string>;
}

export function summarise(
  selected: Set<string>,
  catalog: AgentToolCatalogDto,
  mode: AgentModeLike,
  /** `actAssets.scriptIds.length` for the row being edited; the guided create
   *  flow never sets it, so its default (no authorized scripts) keeps a
   *  script-gated `run_script` counted as an approval request (#5048 QA). */
  context?: AgentOutcomeContext
): {
  operations: number;
  capabilities: number;
  approvalRequests: number;
  loggedProposals: number;
  unattended: string[];
  readOnlyToolCount: number;
} {
  const caps = new Set<string>();
  let approvalRequests = 0;
  let loggedProposals = 0;
  const unattended: string[] = [];
  for (const tool of catalog.tools) {
    for (const op of tool.operations) {
      if (!selected.has(op.key) || op.readOnly) continue;
      caps.add(tool.capability);
      const outcome = outcomeFor(op, mode, context);
      if (outcome === 'approval_request') approvalRequests++;
      else if (outcome === 'logged_proposal') loggedProposals++;
      else unattended.push(op.key);
    }
  }
  return {
    operations: approvalRequests + loggedProposals + unattended.length,
    capabilities: caps.size,
    approvalRequests,
    loggedProposals,
    unattended,
    readOnlyToolCount: catalog.tools.filter((t) => t.readOnly).length,
  };
}
