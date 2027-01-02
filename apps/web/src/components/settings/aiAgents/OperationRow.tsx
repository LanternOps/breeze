import type { AgentToolOperationDto } from '@breeze/shared';
import { badgeClass, type BadgeTone } from '../../aiAgents/statusBadge';
import type { OperationOutcome } from './capabilityModel';

/**
 * Outcome -> badge tone. `approval_request` (tier 3, shadow default) gets the
 * same warning tone as the act-mode card elsewhere in this form;
 * `logged_proposal` (tier 2) is the low-stakes `info` tone; `unattended`
 * (act mode, manifest-eligible) is the one outcome that bypasses a technician
 * entirely, so it gets the strongest tone even though nothing here is an
 * error.
 */
const OUTCOME_TONE: Record<OperationOutcome, BadgeTone> = {
  approval_request: 'warning',
  logged_proposal: 'info',
  unattended: 'danger',
};

export interface OperationRowProps {
  op: AgentToolOperationDto;
  /** Translated operation label (the tool's own label for a bare/single-op tool). */
  label: string;
  checked: boolean;
  /** False when the org's partner-wide baseline does not include this operation. */
  withinCeiling: boolean;
  /** False for a person who may only look at the agent. */
  mayChange?: boolean;
  outcome: OperationOutcome;
  outcomeLabel: string;
  /** Show the literal `tool` or `tool:action` key in mono, gated by the picker's "Show tool names" switch. */
  showKey: boolean;
  policyDecidableTitle: string;
  notInCeilingLabel: string;
  /** Why `outcome` is not `unattended` even though the operation is
   *  act-eligible in act mode (#5048 QA: `run_script` until a script is
   *  authorized). Rendered under the label; omitted when nothing blocks it. */
  note?: string;
  /** #13236 W2: a marker the picker's review row puts on an operation the
   *  agent does not hold ("Not granted"), with its own test id. */
  flag?: { label: string; testId: string };
  onToggle: (key: string) => void;
}

export default function OperationRow({
  op,
  label,
  checked,
  withinCeiling,
  mayChange = true,
  outcome,
  outcomeLabel,
  showKey,
  policyDecidableTitle,
  notInCeilingLabel,
  note,
  flag,
  onToggle,
}: OperationRowProps) {
  const noteId = `operation-note-${op.key.replace(/[^A-Za-z0-9_-]+/g, '-')}`;
  return (
    <li className="flex items-start gap-2 py-1.5 pl-6" data-testid={`operation-row-${op.key}`}>
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 shrink-0 rounded border focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        // The label, outcome badge and note are siblings, not a <label>, so
        // name the control explicitly and attach the note as its description.
        aria-label={`${label} — ${outcomeLabel}`}
        aria-describedby={note ? noteId : undefined}
        checked={checked}
        // A stale grant outside the current ceiling must stay removable —
        // only block a NEW selection outside the ceiling, never block
        // unchecking an existing one.
        disabled={!mayChange || (!withinCeiling && !checked)}
        onChange={() => onToggle(op.key)}
        data-testid={`operation-checkbox-${op.key}`}
      />
      <span className="flex flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span>{label}</span>
        {showKey && <span className="font-mono text-xs text-muted-foreground">{op.key}</span>}
        <span className={badgeClass(OUTCOME_TONE[outcome], { size: 'sm' })}>{outcomeLabel}</span>
        {op.policyDecidable && (
          <span
            aria-hidden="true"
            title={policyDecidableTitle}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
            data-testid={`operation-preauthorizable-${op.key}`}
          />
        )}
        {!withinCeiling && <span className={badgeClass('muted', { size: 'sm' })}>{notInCeilingLabel}</span>}
        {flag && (
          <span className={badgeClass('warning', { size: 'sm' })} data-testid={flag.testId}>
            {flag.label}
          </span>
        )}
        {note && (
          <span id={noteId} className="basis-full text-xs text-muted-foreground" data-testid={`operation-note-${op.key}`}>
            {note}
          </span>
        )}
      </span>
    </li>
  );
}
