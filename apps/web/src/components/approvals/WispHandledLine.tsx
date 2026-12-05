/**
 * #12956 W03b (plan D2/D11): what became of a request Wisp's own policy
 * decided, in the API's own words. Read-only: it carries no control, so a
 * request Wisp is handling can never be approved or denied from here. Once
 * policy has won, Pending never lists the row; Recent is the only home.
 */

export type WispHandled = { state: 'in_progress' | 'ended'; sentence: string };

/** `wispHandled` off the wire, or null when absent (older API), null, or malformed. */
export function parseWispHandled(raw: unknown): WispHandled | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { state, sentence } = raw as { state?: unknown; sentence?: unknown };
  if (state !== 'in_progress' && state !== 'ended') return null;
  if (typeof sentence !== 'string' || sentence.trim() === '') return null;
  return { state, sentence };
}

/** The handled entry of an approvals row (`wispHandled`), or null. */
export function approvalWispHandled(row: { wispHandled?: unknown }): WispHandled | null {
  return parseWispHandled(row.wispHandled);
}

export default function WispHandledLine({ handled, testId }: { handled: WispHandled; testId: string }) {
  return (
    <p className="text-sm" data-testid={testId} data-wisp-state={handled.state}>
      {handled.sentence}
    </p>
  );
}
