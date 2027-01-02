import { useCallback } from "react";
import { useAuditActionFormatter } from "@/lib/auditFormat";
import { useQueuedActionName } from "./queuedActionName";

type NamedActivity = {
  action?: string;
  message?: string;
  resource?: { type?: string | null; name?: string | null } | null;
};

/**
 * What happened, under the name the audit trail gives the same event, followed
 * by what it happened to. The record's own device is not repeated on every row.
 * A command is recorded under its code ("script"), and shown under the name that
 * the card of queued actions has for it.
 */
export function useActivityTitle(): (activity: NamedActivity) => string {
  const formatAction = useAuditActionFormatter();
  const commandName = useQueuedActionName();
  return useCallback(
    (activity) => {
      const name = formatAction(activity.action) || activity.message || "";
      const { type, name: target } = activity.resource ?? {};
      if (!target || type === "device") return name;
      return `${name} — ${type === "device_command" ? commandName(target) : target}`;
    },
    [formatAction, commandName],
  );
}
