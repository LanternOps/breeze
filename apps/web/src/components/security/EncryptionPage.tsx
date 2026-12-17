import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { FilterFieldDefinition } from "@breeze/shared";
import { HardDrive, Lock } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import type { DeviceRow } from "../../lib/deviceList/types";
import type { DeviceAction } from "../devices/list/deviceActions";
import AccessDenied from "../shared/AccessDenied";
import { showToast } from "../shared/Toast";
import type { ListColumn } from "../shared/list/types";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import EncryptionDetailsDrawer from "./EncryptionDetailsDrawer";
import { encryptionMethodLabel, encryptionStatusLabel } from "./encryptionLabels";
import {
  Blank,
  Pill,
  SecurityDeviceList,
  osQuickFilters,
  quickFilter,
  securityFilterField,
  securityStatusOf,
  useSecuritySummary,
  useListAccessDenied,
  type PillTone,
} from "./securityDeviceList";

type T = TFunction<"security">;

type Summary = {
  total: number;
  fullyEncrypted: number;
  partial: number;
  unencrypted: number;
  methodCounts: {
    bitlocker: number;
    filevault: number;
    luks: number;
    none: number;
    // Encrypted devices whose agent reported no method (#9607).
    unknown: number;
  };
  recoveryKeysEscrowed: number;
};

/** Preference key of the list. */
export const ENCRYPTION_LIST_ID = "security.encryption";
const LIST_TEST_ID = "encryption-list";
const SUMMARY_PATH = "/security/encryption?limit=1";

function parseSummary(body: unknown): Summary | null {
  const summary = (body as { summary?: Summary } | null)?.summary;
  return summary && typeof summary.total === "number" ? summary : null;
}

const STATUS_TONE: Record<string, PillTone> = {
  encrypted: "green",
  partial: "amber",
  unencrypted: "red",
};

export const ENCRYPTION_DEFAULT_COLUMNS: readonly string[] = [
  "hostname",
  "os",
  "encryptionMethod",
  "encryptionStatus",
  "recoveryKeyEscrowed",
];

/** Method, status and recovery key escrow, sorted on the server by the projection's keys. */
export function encryptionColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: "encryptionMethod",
      label: t("security:securityEncryptionPage.method"),
      sortKey: "securityStatus.encryptionMethod",
      card: "field",
      testId: "device-col-encryptionMethod",
      exportProjection: { projection: 'securityStatus', field: 'encryptionMethod' },
      exportValue: (row) => securityStatusOf(row)?.encryptionMethod ?? null,
      cell: (row) => {
        const status = securityStatusOf(row);
        if (!status) return <Blank />;
        return (
          <span className="text-sm" data-testid={`encryption-method-${row.id}`}>
            {encryptionMethodLabel(status.encryptionMethod, t)}
          </span>
        );
      },
    },
    {
      id: "encryptionStatus",
      label: t("security:securityEncryptionPage.status"),
      sortKey: "securityStatus.encryptionStatus",
      card: "subtitle",
      testId: "device-col-encryptionStatus",
      exportProjection: { projection: 'securityStatus', field: 'encryptionStatus' },
      exportValue: (row) => securityStatusOf(row)?.encryptionStatus ?? null,
      cell: (row) => {
        const status = securityStatusOf(row);
        if (!status) return <Blank />;
        return (
          <Pill tone={STATUS_TONE[status.encryptionStatus] ?? "slate"} testId={`encryption-status-${row.id}`}>
            {encryptionStatusLabel(status.encryptionStatus, t)}
          </Pill>
        );
      },
    },
    {
      id: "recoveryKeyEscrowed",
      label: t("security:securityEncryptionPage.recoveryKey"),
      sortKey: "securityStatus.recoveryKeyEscrowed",
      card: "field",
      testId: "device-col-recoveryKeyEscrowed",
      exportProjection: { projection: 'securityStatus', field: 'recoveryKeyEscrowed' },
      exportValue: (row) => {
        const status = securityStatusOf(row);
        return status ? String(status.recoveryKeyEscrowed) : null;
      },
      cell: (row) => {
        const status = securityStatusOf(row);
        const testId = `encryption-escrow-${row.id}`;
        if (!status) return <Blank testId={testId} />;
        if (status.recoveryKeyEscrowed) {
          return <Pill tone="green" testId={testId}>{t("security:securityEncryptionPage.escrowed")}</Pill>;
        }
        // A key is expected where something is encrypted, except on Linux.
        if (status.encryptionStatus !== "unencrypted" && row.os !== "linux") {
          return <Pill tone="red" testId={testId}>{t("security:securityEncryptionPage.missing")}</Pill>;
        }
        return <Blank testId={testId} />;
      },
    },
  ];
}

// Every device-level method the server stores (#13852): what an agent reports
// (bitlocker on Windows, filevault on macOS, luks or zfs on Linux) plus the
// server's none and unknown.
const ENCRYPTION_METHODS = ["bitlocker", "filevault", "luks", "zfs", "none", "unknown"] as const;

/**
 * The projection's status, method and escrow fields. The method is offered as
 * the values the server compares (lower case), with the column's labels.
 */
export function encryptionFilterFields(t: T): FilterFieldDefinition[] {
  return [
    securityFilterField("encryptionStatus", t("security:securityEncryptionPage.status"), {
      values: ["encrypted", "partial", "unencrypted"],
      labels: {
        encrypted: t("security:securityEncryptionPage.encrypted"),
        partial: t("security:securityEncryptionPage.partial"),
        unencrypted: t("security:securityEncryptionPage.unencrypted"),
      },
    }),
    securityFilterField("encryptionMethod", t("security:securityEncryptionPage.method"), {
      values: ENCRYPTION_METHODS,
      labels: Object.fromEntries(ENCRYPTION_METHODS.map((method) => [method, encryptionMethodLabel(method, t)])),
    }),
    securityFilterField("recoveryKeyEscrowed", t("security:securityEncryptionPage.recoveryKey"), "boolean"),
  ];
}

export default function EncryptionPage() {
  const { t } = useTranslation("security");
  const summaryState = useSecuritySummary(SUMMARY_PATH, parseSummary, "EncryptionPage");
  const { summary, errorKind, error, loading, reload } = summaryState;
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);
  const [details, setDetails] = useState<DeviceRow | null>(null);

  const refresh = useCallback(() => {
    reload();
    setListKey((key) => key + 1);
  }, [reload]);

  // Every row the list has shown, by row id, for the row action.
  const seenRows = useRef(new Map<string, DeviceRow>());
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
  }, []);

  const columns = useMemo(() => encryptionColumns(t), [t]);
  const filterFields = useMemo(() => encryptionFilterFields(t), [t]);
  const quickFilters = useMemo(
    () => [
      ...(["encrypted", "partial", "unencrypted"] as const).map((state) =>
        quickFilter(`status-${state}`, t(/* i18n-dynamic */ `securityEncryptionPage.${state}`), {
          field: "securityStatus.encryptionStatus",
          operator: "equals",
          value: state,
        }),
      ),
      ...osQuickFilters({
        windows: t("securityEncryptionPage.windows"),
        macos: t("securityEncryptionPage.macos"),
        linux: t("securityEncryptionPage.linux"),
      }),
      quickFilter("escrow-escrowed", t("securityEncryptionPage.keyEscrowed"), {
        field: "securityStatus.recoveryKeyEscrowed",
        operator: "equals",
        value: true,
      }),
      // The rows whose Recovery Key cell reads Missing: no escrowed key where
      // one is expected, which is on an encrypted or partial device that is
      // not Linux (the column's rule). "Not unencrypted" is encrypted or
      // partial (the projection has no other state). Both are notEquals, so
      // the status and OS chips' own choices stay theirs.
      quickFilter(
        "escrow-missing",
        t("securityEncryptionPage.keyMissing"),
        { field: "securityStatus.recoveryKeyEscrowed", operator: "equals", value: false },
        [
          { field: "securityStatus.encryptionStatus", operator: "notEquals", value: "unencrypted" },
          { field: "osType", operator: "notEquals", value: "linux" },
        ],
      ),
    ],
    [t],
  );
  const pageActions = useMemo<DeviceAction[]>(
    () => [
      {
        id: "security-details",
        label: t("securityEncryptionPage.details"),
        appliesTo: () => true,
        visibleFor: (row) => row.class === "agent",
        surfaces: ["row"],
        primary: true,
        run: async (targets) => {
          if (targets.mode !== "ids") return;
          const row = seenRows.current.get(targets.ids[0] ?? "");
          if (row) {
            setDetails(row);
            return;
          }
          // Every row the list offers the action on was read by this page.
          console.error("[security] details could not resolve its row", { ticked: targets.ids.length });
          showToast({ type: "error", message: t("common:list.actionFailed") });
        },
      },
    ],
    [t],
  );

  const header = (withRefresh: boolean) => (
    <SecurityPageHeader
      title={t("securityEncryptionPage.encryptionStatus")}
      subtitle={t("securityEncryptionPage.diskEncryptionAcrossAllDevices")}
      loading={withRefresh ? loading : undefined}
      onRefresh={withRefresh ? refresh : undefined}
    />
  );

  // A 403 is terminal for this user — a retry hits the same permission gate.
  // Stop before the summary tiles: zeros would tell someone who may not see the
  // data that 0 devices are encrypted. (#2472)
  if (errorKind === "denied" || listDenied) {
    return (
      <div className="space-y-6">
        {header(false)}
        <AccessDenied testId="security-encryption-denied" />
      </div>
    );
  }

  // Until the summary loads, and after it fails, a tile shows an em dash,
  // never a fabricated 0 (#2485).
  const stat = (value: number | undefined) => (summary && value !== undefined ? formatNumber(value) : "—");
  const mc = summary?.methodCounts;
  const methodTile = (id: keyof Summary["methodCounts"], label: string) => (
    <div className="rounded-md border bg-muted/30 p-3 text-center" data-testid={`encryption-method-${id}`}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold">{stat(mc ? (mc[id] ?? 0) : undefined)}</p>
    </div>
  );

  return (
    <div className="space-y-6" data-testid="encryption-page">
      {header(true)}

      <div className="grid gap-4 sm:grid-cols-4">
        <SecurityStatCard
          icon={Lock}
          label={t("securityEncryptionPage.totalDevices")}
          testId="encryption-state-total"
          value={stat(summary?.total)}
        />
        <SecurityStatCard
          icon={Lock}
          label={t("securityEncryptionPage.fullyEncrypted")}
          testId="encryption-state-encrypted"
          value={stat(summary?.fullyEncrypted)}
          variant={summary ? "success" : "default"}
        />
        <SecurityStatCard
          icon={HardDrive}
          label={t("securityEncryptionPage.partial")}
          testId="encryption-state-partial"
          value={stat(summary?.partial)}
          variant={summary ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={HardDrive}
          label={t("securityEncryptionPage.unencrypted")}
          testId="encryption-state-unencrypted"
          value={stat(summary?.unencrypted)}
          variant={summary ? "danger" : "default"}
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-5">
        {methodTile("bitlocker", t("securityEncryptionPage.bitlocker"))}
        {methodTile("filevault", t("securityEncryptionPage.filevault"))}
        {methodTile("luks", t("securityEncryptionPage.luks"))}
        {methodTile("none", t("securityEncryptionPage.none"))}
        {methodTile("unknown", t("securityEncryptionPage.unknown"))}
      </div>

      {error && (
        <div
          role="alert"
          data-testid="encryption-summary-error"
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center"
        >
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      <SecurityDeviceList
        listId={ENCRYPTION_LIST_ID}
        label={t("securityEncryptionPage.encryptionStatus")}
        columns={columns}
        defaultColumns={ENCRYPTION_DEFAULT_COLUMNS}
        filterFields={filterFields}
        quickFilters={quickFilters}
        pageActions={pageActions}
        refreshKey={listKey}
        onAccessDenied={setListDenied}
        onRowsLoaded={onRowsLoaded}
        emptyText={t("securityEncryptionPage.noDevicesFound")}
        testId={LIST_TEST_ID}
      />

      {details && (
        <EncryptionDetailsDrawer
          deviceId={details.id}
          deviceName={details.displayName || details.hostname}
          volumes={securityStatusOf(details)?.encryptionVolumes ?? []}
          onClose={() => setDetails(null)}
        />
      )}
    </div>
  );
}
