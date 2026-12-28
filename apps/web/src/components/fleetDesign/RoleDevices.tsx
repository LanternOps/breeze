import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";
import { fetchAllDevices } from "@/lib/devicesFetch";
import { usePermissions } from "@/lib/permissions";
import { EntityLink } from "../shared/EntityLink";
import ReadFailed from "../shared/ReadFailed";

type NamesRead = { orgId: string; state: "reading" | "failed" } | { orgId: string; state: "ready"; names: Record<string, string> };

export interface RoleDeviceNames {
  read: NamesRead | null;
  load: () => Promise<void>;
}

/**
 * The names of the design's devices. The design holds their ids alone, so the
 * organization's devices are read, once and only when a role is opened.
 * Null for a person who may not read devices.
 */
export function useRoleDeviceNames(orgId: string | undefined): RoleDeviceNames | null {
  const { can, permissions } = usePermissions();
  const [read, setRead] = useState<NamesRead | null>(null);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => {
    reading.current?.abort();
    reading.current = null;
  }, [orgId]);

  const load = useCallback(async () => {
    if (!orgId || reading.current) return;
    const mine = new AbortController();
    reading.current = mine;
    setRead({ orgId, state: "reading" });
    try {
      const { data } = await fetchAllDevices({
        signal: mine.signal,
        // The design's organization, also when the header has another one selected.
        fetcher: (url, init) => fetchWithAuth(`${url}&orgId=${encodeURIComponent(orgId)}`, init),
      });
      if (reading.current !== mine) return;
      const names: Record<string, string> = {};
      for (const { id, hostname, displayName } of data as Array<{ id: string; hostname: string; displayName?: string | null }>) {
        names[id] = displayName?.trim() || hostname;
      }
      setRead({ orgId, state: "ready", names });
    } catch (err) {
      if (reading.current !== mine) return;
      console.warn("[fleet-design] could not read the devices of a role", err);
      reading.current = null; // Retry may ask again
      setRead({ orgId, state: "failed" });
    }
  }, [orgId]);

  if (!orgId || (permissions !== undefined && !can("devices", "read"))) return null;
  return { read: read?.orgId === orgId ? read : null, load };
}

/** The devices a role was given, behind the number of them. */
export function RoleDevices({ functionKey, deviceIds, names }: { functionKey: string; deviceIds: string[]; names: RoleDeviceNames }) {
  const { t } = useTranslation("fleetDesign");
  const { read, load } = names;
  const rows = read?.state === "ready"
    ? deviceIds
      .map((id) => ({ id, name: read.names[id] }))
      // A device without a name (gone, or not for this reader) still counts, and stands last.
      .sort((a, b) => Number(!a.name) - Number(!b.name) || (a.name ?? "").localeCompare(b.name ?? ""))
    : [];
  return (
    <details
      className="rounded-md border px-3 py-1.5 text-sm"
      data-testid={`fleet-design-role-devices-${functionKey}`}
      onToggle={(event) => { if (event.currentTarget.open && !read) void load(); }}
    >
      <summary className="cursor-pointer text-xs text-muted-foreground">{t("items.showDevices", { count: deviceIds.length })}</summary>
      {read?.state === "failed" ? (
        <ReadFailed message={t("items.devicesFailed")} onRetry={load} testId={`fleet-design-role-devices-failed-${functionKey}`} />
      ) : read?.state === "ready" ? (
        <ul className="mt-1 max-h-64 list-disc space-y-1 overflow-y-auto pl-5">
          {rows.map(({ id, name }) => (
            <li key={id}><EntityLink kind="device" id={id} name={name ?? t("items.unnamedDevice")} /></li>
          ))}
        </ul>
      ) : (
        <p role="status" className="mt-1 text-xs text-muted-foreground">{t("items.devicesLoading")}</p>
      )}
    </details>
  );
}
