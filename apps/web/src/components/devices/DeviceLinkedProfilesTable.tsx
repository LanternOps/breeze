/**
 * The Linked Profiles tab's members as its own table, shown while the
 * `device_list_v2` preview is off (feature #13852 W5, #13866). With the
 * preview on the tab mounts the shared device list instead.
 */
import { Circle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDate, formatRelativeTime } from "../../lib/dateTimeFormat";
import type { LinkedProfile } from "./linkedProfileRows";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Relative within a day ("5 minutes ago"), the date after that. */
function formatLastSeen(iso: string | null, never: string): string {
  if (!iso) return never;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "Unknown";
  return Date.now() - then < DAY_MS ? formatRelativeTime(iso) : formatDate(iso);
}

export default function DeviceLinkedProfilesTable({
  members,
  deviceId,
  isVmHost,
}: {
  members: LinkedProfile[];
  deviceId: string;
  isVmHost: boolean;
}) {
  const { t } = useTranslation("devices");
  return (
      <div className="overflow-hidden rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">
                {isVmHost ? "Device" : t("deviceLinkedProfilesTab.profile")}
              </th>
              {isVmHost && <th className="px-3 py-2 font-medium">Role</th>}
              <th className="px-3 py-2 font-medium">
                {t("deviceLinkedProfilesTab.os")}
              </th>
              <th className="px-3 py-2 font-medium">
                {t("deviceLinkedProfilesTab.status")}
              </th>
              <th className="px-3 py-2 font-medium">
                {t("deviceLinkedProfilesTab.agent")}
              </th>
              <th className="px-3 py-2 font-medium">
                {t("deviceLinkedProfilesTab.lastSeen")}
              </th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const isOnline = m.status === "online";
              const isCurrent = m.deviceId === deviceId;
              return (
                <tr
                  key={m.deviceId}
                  data-testid={`linked-profile-${m.deviceId}`}
                  className={`border-t ${isOnline ? "" : "text-muted-foreground"} ${isCurrent ? "bg-muted/30" : ""}`}
                >
                  <td className="px-3 py-2">
                    <div className="font-medium">
                      {m.displayName || m.hostname}
                      {isCurrent && (
                        <span className="ml-2 text-xs text-muted-foreground">
                          {t("deviceLinkedProfilesTab.thisDevice")}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {m.hostname}
                    </div>
                  </td>
                  {isVmHost && (
                    <td className="px-3 py-2" data-testid={`linked-profile-${m.deviceId}-role`}>
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
                          m.role === 'host' ? 'border-primary/40 text-primary' : 'text-muted-foreground'
                        }`}
                      >
                        {/* Only assert a role the data actually carries — a
                            null/unknown role (invariant violation, stale
                            payload) renders a neutral dash, not "Guest". */}
                        {m.role === 'host' ? 'Host' : m.role === 'guest' ? 'Guest' : '—'}
                      </span>
                    </td>
                  )}
                  <td className="px-3 py-2 capitalize">
                    {m.osType}{" "}
                    <span className="text-xs text-muted-foreground">
                      {m.osVersion}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`inline-flex items-center gap-1.5 ${isOnline ? "text-success" : "text-muted-foreground"}`}
                      data-testid={`linked-profile-${m.deviceId}-status`}
                    >
                      <Circle
                        className={`h-2 w-2 ${isOnline ? "fill-success" : "fill-muted-foreground"}`}
                      />
                      {isOnline
                        ? t("deviceLinkedProfilesTab.online")
                        : m.status}
                    </span>
                  </td>
                  <td className="px-3 py-2">v{m.agentVersion}</td>
                  <td className="px-3 py-2">{formatLastSeen(m.lastSeenAt, "Never")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
  );
}
