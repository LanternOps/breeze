/**
 * Pending mutating-tool queue. The dispatcher (Task 7) enqueues; the
 * WritePreviewCard resolves via apply()/reject(). Snapshots are immutable and
 * subscribe() fires on every change — useSyncExternalStore-compatible.
 */
import type { CellValue, ClientAiStreamEvent, ToolResultBody, WritePreview } from '../api/types';

/** One tool_request event off the SSE stream (host-neutral discriminant). */
export type ToolRequest = Extract<ClientAiStreamEvent, { type: 'tool_request' }>;

/** Shape of the preview builder — injectable so non-Excel hosts can supply their own. */
export type BuildPreview = (
  toolName: string,
  input: Record<string, unknown>,
) => Promise<WritePreview>;

/**
 * Host-neutral tool runner: applies one tool and never throws (failures become
 * { status: 'error' }). Injected so the store reuses the same executors as the
 * dispatcher without importing the Excel tool layer.
 */
export type Execute = (
  toolName: string,
  input: Record<string, unknown>,
) => Promise<{ status: 'success' | 'error'; output: unknown }>;

export type PendingApproval = {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  preview: WritePreview;
  requestedAt: number;
};

/**
 * One entry in the client-facing "Changes applied" log — the trust/governance
 * record of what the assistant did to this workbook. Newest-first in the panel.
 *
 * `revertible` is true ONLY when a real before-grid was captured (grid previews
 * from write_range / insert_formula). Summary-only tools (create_sheet/table/
 * chart/pivot, format/clear/sort) are recorded as applied-but-not-revertible:
 * we never captured a before-state to restore, so we must not claim we can undo.
 */
export type AppliedChange = {
  id: string;
  toolUseId: string;
  toolName: string;
  /** Sheet-qualified target the change landed on (e.g. "Sheet1!B2:F40"). */
  target: string;
  appliedAt: number;
  /** True only when a before-grid exists and the change can be reverted. */
  revertible: boolean;
  /** Set once the user undoes the change. */
  reverted: boolean;
  /** Pre-change grid (revertible writes only) — what revertChange restores. */
  before?: CellValue[][];
  /** Post-change grid (revertible writes only) — informational. */
  after?: CellValue[][];
  /** The preview's targetInput, so a revert lands on the same captured target. */
  targetInput?: Record<string, unknown>;
  /** Why the last undo did not run (the executor refused it), for the panel to show. */
  revertError?: string;
};

/**
 * Run a preview's target check. A check that throws counts as "moved": when
 * the pane cannot confirm the target, it does not write.
 */
async function checkTarget(preview: WritePreview): Promise<string | null> {
  if (!preview.targetCheck) return null;
  try {
    return await preview.targetCheck();
  } catch {
    return 'The target of this change could not be confirmed.';
  }
}

/** The input actually executed: the request's input pinned to the captured target. */
function pinnedInput(input: Record<string, unknown>, preview: WritePreview): Record<string, unknown> {
  return preview.targetInput ? { ...input, ...preview.targetInput } : input;
}

function autoSwitchedOffResult(toolUseId: string): ToolResultBody {
  return {
    toolUseId,
    status: 'error',
    output: {
      error:
        'Not applied: changes now need the user\'s approval before they are made, and Auto-apply was switched off before this one ran. Nothing was changed. If the change is still wanted, propose it again so the user can review it.',
    },
  };
}

function movedResult(toolUseId: string, reason: string): ToolResultBody {
  return {
    toolUseId,
    status: 'error',
    output: {
      error: `${reason} Nothing was changed. If the change is still wanted, propose it again for the current target so the user can review it.`,
    },
  };
}

function expiredResult(toolUseId: string): ToolResultBody {
  return {
    toolUseId,
    status: 'error',
    output: {
      error:
        'Not applied: the user did not answer in time. Nothing was changed. If the change is still wanted, propose it again so the user can review it.',
    },
  };
}

/**
 * How long Breeze waits for an answer to a proposed change, mirrored from
 * CLIENT_MUTATING_TOOL_TIMEOUT_MS (apps/api/src/services/clientAiToolBridge.ts).
 * Breeze says when it stops waiting; this covers a pane that could not hear it
 * (the computer slept, the connection was gone).
 */
export const APPROVAL_WINDOW_MS = 300_000;

let changeSeq = 0;
function nextChangeId(): string {
  changeSeq += 1;
  return `chg-${Date.now()}-${changeSeq}`;
}

export type ApprovalDeps = {
  postToolResult: (result: ToolResultBody) => Promise<void>;
  /**
   * Tool runner. REQUIRED — bound to the host's tool layer by the composition
   * root (ChatPane) so apply/auto-apply/revert use the same executors as the
   * dispatcher. The store never imports a host tool layer itself.
   */
  execute: Execute;
  /**
   * Preview builder. REQUIRED — the host supplies its own (Excel before/after
   * card, or a non-Excel host's equivalent) via the HostAdapter.
   */
  buildPreview: BuildPreview;
  /**
   * Sink for a FAILED postToolResult (network error, 5xx, or the post-timeout
   * 404 unknown_tool_request). OPTIONAL — when unset, post failures are
   * swallowed (back-compat). The composition root (ChatController) binds this to
   * classify benign-vs-surfaced and route to the pane banner + a log. Without
   * it a rejected post would vanish: no banner, no log, and the parked SDK turn
   * hangs until the 300s bridge timeout. Gets the result too, so that it can be
   * sent again; `status: 'success'` means that the document was changed.
   */
  reportPostError?: (err: unknown, result: ToolResultBody) => void;
  /**
   * Told when a change is refused because its target moved since it was
   * proposed (see WritePreview.targetCheck), with the host's reason, so the
   * pane can tell the user and not only the model. OPTIONAL.
   */
  onTargetMoved?: (reason: string) => void;
  /**
   * Told when a change is not made because its time is over and Breeze has not
   * said so: the connection or the turn may be gone. OPTIONAL.
   */
  onExpired?: () => void;
};

export class ApprovalStore {
  private queue: readonly PendingApproval[] = [];
  private listeners = new Set<() => void>();
  /**
   * Pane-local Auto/Ask toggle. Auto means a mutating tool applies the instant
   * it arrives, with NO preview card. Defaults to Ask (false) — and the pane
   * only ever flips this on when the ORG policy is writeApproval='allow_auto'.
   * The approval is a control in the pane: the server tells the pane the
   * policy (session create, history, each turn's start, each tool request)
   * and the controller switches this off whenever it sees anything else.
   */
  private autoApply = false;
  /**
   * Bumped whenever Auto-apply is switched off. A write accepted under Auto
   * that has not run yet compares its captured value and is not run.
   */
  private autoEpoch = 0;
  /** Client-facing "Changes applied" log (newest-first). */
  private applied: readonly AppliedChange[] = [];
  /**
   * Bumped by discardPending(). A request whose preview was still being built,
   * or an Apply still running, when the conversation changed compares its
   * captured value against this and stops instead of landing in the new one.
   */
  private conversation = 0;
  /** Requests that Breeze has closed: their change must not be made any more. */
  private closed = new Set<string>();
  /**
   * Requests that were neither made nor refused yet: preview being built, card
   * open, or target being checked. Each has a clock, for the case that Breeze
   * never says that it stopped waiting.
   */
  private open = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private deps: ApprovalDeps) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /**
   * Post a tool result to the server, surfacing (not swallowing) a rejected
   * post. A failed post means the model's parked turn never gets its result —
   * left silent it would hang until the 300s bridge timeout. We route the error
   * to `reportPostError` (the pane decides benign-vs-surface + logs); the local
   * Office.js write has already happened, so we don't unwind it.
   */
  private async postResult(result: ToolResultBody): Promise<void> {
    const conversation = this.conversation;
    try {
      await this.deps.postToolResult(result);
    } catch (err) {
      // The pane moved to another conversation meanwhile: this result is not its own.
      if (conversation !== this.conversation) return;
      this.deps.reportPostError?.(err, result);
    }
  }

  getPending(): readonly PendingApproval[] {
    return this.queue;
  }

  /** The applied-changes log, newest-first. useSyncExternalStore-compatible. */
  getAppliedChanges(): readonly AppliedChange[] {
    return this.applied;
  }

  /**
   * Record an applied mutation in the change log. Called from BOTH the
   * Apply-card path and the auto-apply path (only when execution succeeded).
   * A 'grid' preview carries before/after → revertible; anything else is logged
   * applied-but-not-revertible.
   */
  private recordApplied(toolUseId: string, preview: WritePreview): void {
    const grid = preview.kind === 'grid' ? preview : null;
    const entry: AppliedChange = {
      id: nextChangeId(),
      toolUseId,
      toolName: preview.toolName,
      target: preview.target,
      appliedAt: Date.now(),
      revertible: grid !== null,
      reverted: false,
      ...(grid ? { before: grid.before, after: grid.after } : {}),
      ...(preview.targetInput ? { targetInput: preview.targetInput } : {}),
    };
    this.applied = [entry, ...this.applied];
    this.notify();
  }

  /** Whether the change of this request was made in the document. */
  wasApplied(toolUseId: string): boolean {
    return this.applied.some((c) => c.toolUseId === toolUseId);
  }

  isAutoApply(): boolean {
    return this.autoApply;
  }

  setAutoApply(value: boolean): void {
    if (this.autoApply === value) return;
    this.autoApply = value;
    if (!value) this.autoEpoch += 1;
    this.notify();
  }

  /**
   * The conversation changed (New chat or Resume): drop every pending card, and
   * any card still being prepared, without executing or reporting anything. A
   * card belongs to the session that proposed it and can no longer be applied
   * once the pane has moved on. The change log is kept.
   */
  discardPending(): void {
    this.conversation += 1;
    this.closed.clear();
    for (const id of [...this.open.keys()]) this.finish(id);
    if (this.queue.length === 0) return;
    this.queue = [];
    this.notify();
  }

  /**
   * Breeze closed a request (it was answered, or Breeze stopped waiting): take
   * its card away. Returns true when nobody had answered the card yet.
   */
  withdraw(toolUseId: string): boolean {
    this.closed.add(toolUseId);
    const wasOpen = this.finish(toolUseId);
    this.take(toolUseId);
    return wasOpen;
  }

  /** The requests that were neither made nor refused yet. */
  getOpen(): string[] {
    return [...this.open.keys()];
  }

  /** The answer is over: nothing waits for its changes any more. Returns true when one was still open. */
  withdrawAll(): boolean {
    const ids = [...this.open.keys()];
    for (const id of ids) this.withdraw(id);
    return ids.length > 0;
  }

  /** The request is made, refused or closed: stops its clock. Returns false when it was not open. */
  private finish(toolUseId: string): boolean {
    clearTimeout(this.open.get(toolUseId));
    return this.open.delete(toolUseId);
  }

  /** Whether Breeze has closed this request. */
  isClosed(toolUseId: string): boolean {
    return this.closed.has(toolUseId);
  }

  /** Whether the change of a request that arrived at `requestedAt` may no longer be made. */
  private isTooLate(toolUseId: string, requestedAt: number): boolean {
    return this.closed.has(toolUseId) || Date.now() - requestedAt >= APPROVAL_WINDOW_MS;
  }

  private async refuseExpired(toolUseId: string): Promise<void> {
    this.finish(toolUseId);
    // Breeze closed the request itself: it knows, and the person was told then.
    if (this.closed.has(toolUseId)) return;
    this.deps.onExpired?.();
    await this.postResult(expiredResult(toolUseId));
  }

  async enqueue(request: ToolRequest): Promise<void> {
    const requestedAt = Date.now();
    this.open.set(
      request.toolUseId,
      setTimeout(() => {
        // Breeze stopped waiting at the same moment, so there is nothing to report.
        if (this.withdraw(request.toolUseId)) this.deps.onExpired?.();
      }, APPROVAL_WINDOW_MS),
    );
    let preview: WritePreview;
    const buildPreview = this.deps.buildPreview;
    const conversation = this.conversation;
    // Whether this write may apply without a card is decided when it arrives:
    // turning Auto on while its preview builds does not grant it afterwards,
    // and turning Auto off (or off and on again) meanwhile revokes it.
    const autoAtReceipt = this.autoApply;
    const autoEpochAtReceipt = this.autoEpoch;
    try {
      preview = await buildPreview(request.toolName, request.input);
    } catch (err) {
      // Another conversation, or Breeze closed the request meanwhile.
      if (conversation !== this.conversation || !this.finish(request.toolUseId)) return;
      // Malformed input (bad address etc.): tell the model now instead of
      // rendering a broken card the user can't reason about. (Same in Auto
      // mode — a write we can't preview is one we won't silently execute.)
      await this.postResult({
        toolUseId: request.toolUseId,
        status: 'error',
        output: { error: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
    // The pane moved to another conversation while the preview was built.
    if (conversation !== this.conversation) return;
    // Breeze closed the request meanwhile; the pane has told the user.
    if (this.closed.has(request.toolUseId)) return;
    // Auto mode: apply straight through, skipping the queue/card. The write is
    // still executed via Office.js AND reported to the server (recorded/audited
    // exactly like a user-approved Apply) — it's just not gated on a click.
    if (autoAtReceipt && this.autoApply && autoEpochAtReceipt === this.autoEpoch) {
      const autoEpoch = this.autoEpoch;
      const moved = await checkTarget(preview);
      if (conversation !== this.conversation) return;
      // Auto-apply was switched off (for example the organization changed
      // the policy to Ask) before this write ran: do not run it.
      if (autoEpoch !== this.autoEpoch && this.finish(request.toolUseId)) {
        await this.postResult(autoSwitchedOffResult(request.toolUseId));
        return;
      }
      if (this.isTooLate(request.toolUseId, requestedAt)) {
        await this.refuseExpired(request.toolUseId);
        return;
      }
      this.finish(request.toolUseId);
      if (moved) {
        this.deps.onTargetMoved?.(moved);
        await this.postResult(movedResult(request.toolUseId, moved));
        return;
      }
      const run = this.deps.execute;
      const { status, output } = await run(request.toolName, pinnedInput(request.input, preview));
      if (status === 'success') this.recordApplied(request.toolUseId, preview);
      // Same rule as Apply: never post into a conversation the pane moved to.
      if (conversation !== this.conversation) return;
      await this.postResult({ toolUseId: request.toolUseId, status, output });
      return;
    }
    this.queue = [
      ...this.queue,
      {
        toolUseId: request.toolUseId,
        toolName: request.toolName,
        input: request.input,
        preview,
        requestedAt,
      },
    ];
    this.notify();
  }

  private take(toolUseId: string): PendingApproval | null {
    const found = this.queue.find((p) => p.toolUseId === toolUseId) ?? null;
    if (found) {
      this.queue = this.queue.filter((p) => p.toolUseId !== toolUseId);
      this.notify();
    }
    return found;
  }

  /** Apply → execute via Office.js, then report success/error to the server. */
  async apply(toolUseId: string): Promise<void> {
    const pending = this.take(toolUseId);
    if (!pending) return;
    const conversation = this.conversation;
    // Refuse a write whose implicit target (selection, open email) is no
    // longer the one the card was proposed for; the model is asked to
    // propose the change again for the current target.
    const moved = await checkTarget(pending.preview);
    if (conversation !== this.conversation) return;
    if (this.isTooLate(toolUseId, pending.requestedAt)) {
      await this.refuseExpired(toolUseId);
      return;
    }
    this.finish(toolUseId);
    if (moved) {
      this.deps.onTargetMoved?.(moved);
      await this.postResult(movedResult(toolUseId, moved));
      return;
    }
    const run = this.deps.execute;
    const { status, output } = await run(pending.toolName, pinnedInput(pending.input, pending.preview));
    if (status === 'success') this.recordApplied(toolUseId, pending.preview);
    // The result belongs to the session that proposed the change; never post
    // it under a conversation the pane switched to while the write ran.
    if (conversation !== this.conversation) return;
    await this.postResult({ toolUseId, status, output });
  }

  /** Reject → report 'rejected' WITHOUT executing anything. */
  async reject(toolUseId: string, reason = 'User rejected the change'): Promise<void> {
    const pending = this.take(toolUseId);
    if (!pending) return;
    this.finish(toolUseId);
    await this.postResult({ toolUseId, status: 'rejected', output: { reason } });
  }

  /**
   * Undo a logged change by re-writing its captured before-grid back to the
   * target — through the SAME write_range executor the original write used (no
   * duplicated Office.js). This is a user-initiated undo, NOT a model turn, so
   * we do NOT post a tool result. No-op for non-revertible / already-reverted /
   * unknown ids. On success the entry is marked reverted.
   */
  async revertChange(id: string): Promise<void> {
    const entry = this.applied.find((c) => c.id === id) ?? null;
    if (!entry || !entry.revertible || entry.reverted || !entry.before) return;
    const run = this.deps.execute;
    const { status, output } = await run('write_range', {
      address: entry.target,
      cells: entry.before,
      ...entry.targetInput,
    });
    if (status !== 'success') {
      // A refused undo (the sheet was renamed or replaced since) is shown on
      // the entry rather than dropped silently.
      const reason = output && typeof output === 'object' && typeof (output as { error?: unknown }).error === 'string'
        ? (output as { error: string }).error
        : 'This change could not be undone.';
      this.applied = this.applied.map((c) => (c.id === id ? { ...c, revertError: reason } : c));
      this.notify();
      return;
    }
    this.applied = this.applied.map((c) => (c.id === id ? { ...c, reverted: true, revertError: undefined } : c));
    this.notify();
  }
}
