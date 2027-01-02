import { useCallback } from "react";
import { useAuditActionFormatter } from "@/lib/auditFormat";

type NamedActivity = {
  action?: string;
  message?: string;
  resource?: { type?: string | null; name?: string | null } | null;
};

/**
 * What happened, under the name the audit trail gives the same event, followed
 * by what it happened to. The record's own device is not repeated on every row.
 */
export function useActivityTitle(): (activity: NamedActivity) => string {
  const formatAction = useAuditActionFormatter();
  return useCallback(
    (activity) => {
      const name = formatAction(activity.action) || activity.message || "";
      const target = activity.resource?.type === "device" ? null : activity.resource?.name;
      return target ? `${name} — ${target}` : name;
    },
    [formatAction],
  );
}
