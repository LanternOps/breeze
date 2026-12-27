import type { AiAgentRunTriggerRecordDto } from '@breeze/shared';
import { EntityLink } from '../shared/EntityLink';

/**
 * What started a run: the kind in words and, when the server names it for this
 * viewer, a link to the alert or ticket itself.
 */
export function RunTrigger({ label, record }: { label: string; record?: AiAgentRunTriggerRecordDto | null }) {
  if (!record) return <>{label}</>;
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-x-1.5">
      <span>{label}</span>
      <EntityLink
        kind={record.kind}
        id={record.id}
        name={record.number ? `${record.number} ${record.title}` : record.title}
        className="max-w-xs"
      />
    </span>
  );
}
