import { useCallback } from "react";
import { useAuditActionFormatter } from "@/lib/auditFormat";

/**
 * What a command of this type does, under the name that the Activity tab and the
 * audit trail have for it: theirs is "Queued command: Verify backup", and here
 * the heading says already that it is queued. A type without a name there shows
 * the words of the type.
 */
export function useQueuedActionName(): (type: string) => string {
  const formatAction = useAuditActionFormatter();
  return useCallback(
    (type) => {
      const [before = ""] = formatAction("agent.command.*").split("{command}");
      const name = formatAction(`agent.command.${type}`);
      return name.startsWith(before) ? name.slice(before.length) : name;
    },
    [formatAction],
  );
}
