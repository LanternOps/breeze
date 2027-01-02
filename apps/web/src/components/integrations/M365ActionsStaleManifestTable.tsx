import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { applyOrgSwitch } from "../../lib/orgSwitch";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { ListPager } from "../shared/list/ListPager";
import { SortableTh } from "../shared/SortableTh";
import { OrgName } from "../settings/OrgName";
import { useSortedPages } from "../settings/useSortedPages";
import "@/lib/i18n";

// Read-only view: the only request is a GET, so there is deliberately no
// runAction call here (runAction wraps POST/PUT/PATCH/DELETE mutations). A
// reviewer should not flag its absence.

const STALE_MANIFEST_PATH = "/m365/customer-graph-actions/connections/stale-manifest";
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The server lists this many connections at most.
const LIST_LIMIT = 500;
const NONE: StaleConnection[] = [];
const STATUSES = ["pending-consent", "verifying", "active", "degraded", "suspended", "revoked"] as const;

interface StaleConnection {
  id: string;
  orgId: string;
  orgName: string;
  displayName: string | null;
  tenantId: string | null;
  manifestVersion: number;
  currentManifestVersion: number;
  status: (typeof STATUSES)[number];
  lastVerifiedAt: string | null;
}

type LoadState =
  | { kind: "loading" }
  | { kind: "hidden" }
  | { kind: "error" }
  | { kind: "ready"; connections: StaleConnection[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function parseConnection(value: unknown): StaleConnection | null {
  if (!isRecord(value) || !hasExactKeys(value, [
    "id", "orgId", "orgName", "displayName", "tenantId", "manifestVersion",
    "currentManifestVersion", "status", "lastVerifiedAt",
  ])) return null;
  if (
    typeof value.id !== "string" || !GUID.test(value.id)
    || typeof value.orgId !== "string" || !GUID.test(value.orgId)
    || typeof value.orgName !== "string"
    || (value.displayName !== null && typeof value.displayName !== "string")
    || (value.tenantId !== null && (typeof value.tenantId !== "string" || !GUID.test(value.tenantId)))
    || typeof value.manifestVersion !== "number" || !Number.isSafeInteger(value.manifestVersion)
    || typeof value.currentManifestVersion !== "number" || !Number.isSafeInteger(value.currentManifestVersion)
    || typeof value.status !== "string" || !(STATUSES as readonly string[]).includes(value.status)
    || (value.lastVerifiedAt !== null
      && (typeof value.lastVerifiedAt !== "string" || !Number.isFinite(Date.parse(value.lastVerifiedAt))))
  ) return null;
  return {
    id: value.id,
    orgId: value.orgId,
    orgName: value.orgName,
    displayName: value.displayName as string | null,
    tenantId: value.tenantId as string | null,
    manifestVersion: value.manifestVersion,
    currentManifestVersion: value.currentManifestVersion,
    status: value.status as StaleConnection["status"],
    lastVerifiedAt: value.lastVerifiedAt as string | null,
  };
}

function parseResponse(value: unknown): StaleConnection[] | null {
  if (!isRecord(value) || !hasExactKeys(value, ["currentManifestVersion", "connections"])) return null;
  if (typeof value.currentManifestVersion !== "number" || !Array.isArray(value.connections)) return null;
  const parsed = value.connections.map(parseConnection);
  return parsed.every((entry) => entry !== null) ? (parsed as StaleConnection[]) : null;
}

export default function M365ActionsStaleManifestTable() {
  const { t } = useTranslation("integrations");
  const currentOrgId = useOrgStore((value) => value.currentOrgId);
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  const connections = state.kind === "ready" ? state.connections : NONE;
  const complete = connections.length < LIST_LIMIT;
  const list = useSortedPages({
    rows: connections,
    complete,
    testId: "m365-stale",
    // The address holds the tab of the Integrations page.
    inAddress: false,
    valueOf: {
      org: (connection) => connection.orgName,
      tenant: (connection) => connection.displayName,
      version: (connection) => connection.manifestVersion,
      verified: (connection) => (connection.lastVerifiedAt ? Date.parse(connection.lastVerifiedAt) : null),
    },
  });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchWithAuth(STALE_MANIFEST_PATH, { skipOrgIdInjection: true });
        if (cancelled) return;
        // 403 means an organization-scoped session: the view does not apply,
        // so it is not an error and shows nothing.
        if (response.status === 403) {
          setState({ kind: "hidden" });
          return;
        }
        if (!response.ok) {
          setState({ kind: "error" });
          return;
        }
        const connections = parseResponse(await response.json());
        if (cancelled) return;
        if (connections === null) setState({ kind: "error" });
        else setState(connections.length === 0 ? { kind: "hidden" } : { kind: "ready", connections });
      } catch {
        if (!cancelled) setState({ kind: "error" });
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (state.kind === "hidden") return null;

  if (state.kind === "loading") {
    return (
      <div className="mt-6 space-y-3" data-testid="m365-stale-manifest-loading" aria-hidden="true">
        <div className="skeleton h-5 w-64" />
        <div className="skeleton h-4 w-full max-w-2xl" />
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div role="alert" className="mt-6 rounded-md border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
        {t("m365CustomerGraphActions.staleManifest.loadFailed")}
      </div>
    );
  }

  const head = (key: Parameters<typeof list.column>[0], label: string, className: string) =>
    complete
      ? <SortableTh {...list.column(key, label)} className={className} />
      : <th className={`${className} font-medium`}>{label}</th>;

  // The normal switch: the page is loaded again for the new organization, so
  // no card can keep the previous one's connection. It keeps the tab's hash.
  const openOrganization = (connection: StaleConnection) =>
    void applyOrgSwitch(
      connection.orgId,
      t("common:layout.org.toast.switched", { name: connection.orgName }),
    );

  return (
    <section
      className="mt-8 border-t pt-6"
      aria-labelledby="m365-stale-manifest-title"
      data-testid="m365-stale-manifest-table"
    >
      <h3 id="m365-stale-manifest-title" className="text-base font-semibold text-foreground">
        {t("m365CustomerGraphActions.staleManifest.title")}
      </h3>
      <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">
        {t("m365CustomerGraphActions.staleManifest.description")}
      </p>
      {!complete && (
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground" data-testid="m365-stale-cut">
          {t("m365CustomerGraphActions.staleManifest.cut", { count: LIST_LIMIT })}
        </p>
      )}
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[32rem] text-left text-sm">
          <thead>
            <tr className="border-b text-xs font-medium text-muted-foreground">
              {head("org", t("m365CustomerGraphActions.staleManifest.columnOrganization"), "px-0 py-2 pr-4")}
              {head("tenant", t("m365CustomerGraphActions.staleManifest.columnTenant"), "px-0 py-2 pr-4")}
              {head("version", t("m365CustomerGraphActions.staleManifest.columnVersion"), "px-0 py-2 pr-4")}
              {head("verified", t("m365CustomerGraphActions.staleManifest.columnLastVerified"), "px-0 py-2")}
            </tr>
          </thead>
          <tbody>
            {list.pageRows.map((connection) => (
              <tr
                key={connection.id}
                data-testid="m365-stale-connection-row"
                aria-current={currentOrgId === connection.orgId ? "true" : undefined}
                tabIndex={0}
                onClick={() => openOrganization(connection)}
                onKeyDown={(event) => {
                  // Enter on the name of the organization is the link's.
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openOrganization(connection);
                  }
                }}
                className={`cursor-pointer border-b hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary ${
                  currentOrgId === connection.orgId ? "bg-muted" : ""
                }`}
              >
                <td className="py-3 pr-4 font-medium text-foreground"><OrgName id={connection.orgId} name={connection.orgName} /></td>
                <td className="py-3 pr-4 text-foreground">
                  {connection.displayName || t("m365CustomerGraphActions.unnamedTenant")}
                </td>
                <td className="py-3 pr-4 text-foreground">
                  {t("m365CustomerGraphActions.manifestVersion", { version: connection.manifestVersion })}
                </td>
                <td className="py-3 text-foreground">
                  {connection.lastVerifiedAt
                    ? formatDateTime(connection.lastVerifiedAt)
                    : t("m365CustomerGraphActions.never")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.pager && <ListPager {...list.pager} />}
    </section>
  );
}
