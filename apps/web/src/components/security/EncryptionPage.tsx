import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import type { FilterFieldDefinition } from "@breeze/shared";
import { CircleDashed, CircleHelp, HardDrive, Lock } from "lucide-react";
import { formatNumber } from "@/lib/utils";
import { claimSamePageHashClick } from "../../lib/samePageHashClick";
import AccessDenied from "../shared/AccessDenied";
import SecurityPageHeader from "./SecurityPageHeader";
import SecurityStatCard from "./SecurityStatCard";
import DeviceNotListedDrawer from "./DeviceNotListedDrawer";
import { securityListHref } from "./securityListHref";
import { useDeviceDetails } from "./useDeviceDetails";
import EncryptionDetailsDrawer, { reportedVolumes } from "./EncryptionDetailsDrawer";
import { encryptionMethodLabel } from "./encryptionLabels";
import {
  SecurityDeviceList,
  SummaryTiles,
  osQuickFilters,
  quickFilter,
  securityFilterField,
  securityStatusOf,
  useListAccessDenied,
} from "./securityDeviceList";
import { NOT_REPORTED_CONDITION, useSecurityTiles, type TileConditions } from "./securityTiles";

type T = TFunction<"security">;
type MethodTile = "bitlocker" | "filevault" | "luks" | "none" | "unknown" | "other";

/** Preference key of the list. */
export const ENCRYPTION_LIST_ID = "security.encryption";
const LIST_TEST_ID = "encryption-list";

const isState = (value: string) => ({ field: "securityStatus.encryptionStatus", operator: "equals", value }) as const;
const isMethod = (value: string) => ({ field: "securityStatus.encryptionMethod", operator: "equals", value }) as const;

/**
 * The tiles (#13852): the four states and "Not reported" are the status quick
 * filters' conditions and partition the list, so their sum is the total; the
 * methods are the method filter's. `stateUnknown` is a report whose state could
 * not be read; its method is `unknown` too, so `unknown` counts it as well. A
 * method is `none` exactly when the device is unencrypted, so that tile is the
 * unencrypted count.
 */
export const ENCRYPTION_TILES = {
  encrypted: isState("encrypted"),
  partial: isState("partial"),
  unencrypted: isState("unencrypted"),
  stateUnknown: isState("unknown"),
  notReported: NOT_REPORTED_CONDITION,
  bitlocker: isMethod("bitlocker"),
  filevault: isMethod("filevault"),
  luks: isMethod("luks"),
  unknown: isMethod("unknown"),
} satisfies TileConditions<string>;

export const ENCRYPTION_DEFAULT_COLUMNS: readonly string[] = [
  "hostname",
  "os",
  "encryptionMethod",
  "encryptionStatus",
  "recoveryKeyEscrowed",
];

// Every device-level method the server stores (#13852): what an agent reports
// (bitlocker on Windows, filevault on macOS, luks or zfs on Linux) plus the
// server's none and unknown.
const ENCRYPTION_METHODS = ["bitlocker", "filevault", "luks", "zfs", "none", "unknown"] as const;

/**
 * The method as a choice of the values the server compares (lower case), with
 * the column's labels. The family's own field is free text, which would leave
 * a person to type `bitlocker` exactly; every other field is the family's.
 */
export function encryptionFilterFields(t: T): FilterFieldDefinition[] {
  return [
    {
      ...securityFilterField("encryptionMethod", t("factsSecurity:fields.encryptionMethod"), {
        values: ENCRYPTION_METHODS,
        labels: Object.fromEntries(ENCRYPTION_METHODS.map((method) => [method, encryptionMethodLabel(method, t)])),
      }),
      category: "facts.security",
      categoryLabel: t("factsSecurity:family"),
    },
  ];
}

export default function EncryptionPage() {
  const { t } = useTranslation("security");
  const tiles = useSecurityTiles(ENCRYPTION_TILES, "EncryptionPage");
  const { summary, errorKind, loading, reload } = tiles;
  const [listDenied, setListDenied] = useListAccessDenied();
  const [listKey, setListKey] = useState(0);

  const refresh = useCallback(() => {
    reload();
    setListKey((key) => key + 1);
  }, [reload]);

  const details = useDeviceDetails(t("securityEncryptionPage.details"));
  const pageActions = useMemo(() => [details.action], [details.action]);

  const filterFields = useMemo(() => encryptionFilterFields(t), [t]);
  const quickFilters = useMemo(
    () => [
      ...(["encrypted", "partial", "unencrypted", "unknown"] as const).map((state) =>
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
      // not Linux (the column's rule). Neither unencrypted nor unknown is
      // encrypted or partial (the projection has no other state). All are
      // notEquals, so the status and OS chips' own choices stay theirs.
      quickFilter(
        "escrow-missing",
        t("securityEncryptionPage.keyMissing"),
        { field: "securityStatus.recoveryKeyEscrowed", operator: "equals", value: false },
        [
          { field: "securityStatus.encryptionStatus", operator: "notEquals", value: "unencrypted" },
          { field: "securityStatus.encryptionStatus", operator: "notEquals", value: "unknown" },
          { field: "osType", operator: "notEquals", value: "linux" },
        ],
      ),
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

  // A number that was read leads to its devices in the list below.
  const listHref = (key: keyof typeof ENCRYPTION_TILES) => (summary ? securityListHref("/security/encryption", ENCRYPTION_TILES[key]) : undefined);
  // Until the tiles load, and after they fail, a tile shows an em dash,
  // never a fabricated 0 (#2485).
  const stat = (value: number | undefined) => (summary && value !== undefined ? formatNumber(value) : "—");
  // The states and "Not reported" are the whole list.
  const total = summary
    ? summary.encrypted + summary.partial + summary.unencrypted + summary.stateUnknown + summary.notReported
    : undefined;
  // Other has no count of its own. A method is none exactly when the device is
  // unencrypted, so every device in another state has one of the named methods,
  // Unknown or another, and Other is what those leave. A device with no report
  // is in no state.
  const otherCount = summary
    ? Math.max(0, summary.encrypted + summary.partial + summary.stateUnknown - summary.bitlocker - summary.filevault - summary.luks - summary.unknown)
    : undefined;
  const methodCount = (id: MethodTile) =>
    summary ? (id === "none" ? summary.unencrypted : id === "other" ? otherCount : summary[id]) : undefined;
  const methodTile = (id: MethodTile, label: string) => {
    const testId = `encryption-method-${id}`;
    const body = (
      <>
        <span className="block text-xs text-muted-foreground">{label}</span>
        <span className="block text-lg font-semibold">{stat(methodCount(id))}</span>
      </>
    );
    // Other is what the named methods leave: no filter lists it.
    const href = id === "other" ? undefined : listHref(id === "none" ? "unencrypted" : id);
    if (!href) return <div className="rounded-md border bg-muted/30 p-3 text-center" data-testid={testId}>{body}</div>;
    return (
      <a
        href={href}
        onClick={(event) => claimSamePageHashClick(event)}
        className="rounded-md border bg-muted/30 p-3 text-center hover:border-primary/40"
        data-testid={testId}
      >
        {body}
      </a>
    );
  };

  return (
    <div className="space-y-6" data-testid="encryption-page">
      {header(true)}

      <SummaryTiles label={t("securityEncryptionPage.encryptionStatus")} read={tiles} testId="encryption-summary-error">
      <div className="grid gap-4 sm:grid-cols-3 xl:grid-cols-6">
        <SecurityStatCard
          icon={Lock}
          label={t("securityEncryptionPage.totalDevices")}
          testId="encryption-state-total"
          href={summary ? securityListHref("/security/encryption", null) : undefined}
          value={stat(total)}
        />
        <SecurityStatCard
          icon={Lock}
          label={t("securityEncryptionPage.fullyEncrypted")}
          testId="encryption-state-encrypted"
          href={listHref("encrypted")}
          value={stat(summary?.encrypted)}
          variant={summary ? "success" : "default"}
        />
        <SecurityStatCard
          icon={HardDrive}
          label={t("securityEncryptionPage.partial")}
          testId="encryption-state-partial"
          href={listHref("partial")}
          value={stat(summary?.partial)}
          variant={summary ? "warning" : "default"}
        />
        <SecurityStatCard
          icon={HardDrive}
          label={t("securityEncryptionPage.unencrypted")}
          testId="encryption-state-unencrypted"
          href={listHref("unencrypted")}
          value={stat(summary?.unencrypted)}
          variant={summary ? "danger" : "default"}
        />
        <SecurityStatCard
          icon={CircleHelp}
          label={t("securityEncryptionPage.unknown")}
          testId="encryption-state-unknown"
          href={listHref("stateUnknown")}
          value={stat(summary?.stateUnknown)}
        />
        <SecurityStatCard
          icon={CircleDashed}
          label={t("security:securityDeviceList.notReported")}
          testId="encryption-state-not-reported"
          href={listHref("notReported")}
          value={stat(summary?.notReported)}
        />
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-6">
        {methodTile("bitlocker", t("securityEncryptionPage.bitlocker"))}
        {methodTile("filevault", t("securityEncryptionPage.filevault"))}
        {methodTile("luks", t("securityEncryptionPage.luks"))}
        {methodTile("none", t("securityEncryptionPage.none"))}
        {methodTile("unknown", t("securityEncryptionPage.unknown"))}
        {methodTile("other", t("securityEncryptionPage.other"))}
      </div>
      </SummaryTiles>

      <SecurityDeviceList
        listId={ENCRYPTION_LIST_ID}
        label={t("securityEncryptionPage.encryptionStatus")}
        defaultColumns={ENCRYPTION_DEFAULT_COLUMNS}
        filterFields={filterFields}
        quickFilters={quickFilters}
        pageActions={pageActions}
        refreshKey={listKey}
        onDevicesChanged={reload}
        onAccessDenied={setListDenied}
        onRowsLoaded={details.onRowsLoaded}
        emptyText={t("securityEncryptionPage.noDevicesFound")}
        testId={LIST_TEST_ID}
      />

      {details.row && (
        <EncryptionDetailsDrawer
          deviceId={details.row.id}
          deviceName={details.row.displayName || details.row.hostname}
          volumes={reportedVolumes(securityStatusOf(details.row)?.encryptionVolumes)}
          onClose={details.close}
        />
      )}
      {details.notListed && details.openId && (
        <DeviceNotListedDrawer deviceId={details.openId} title={t("securityEncryptionPage.details")} onClose={details.close} />
      )}
    </div>
  );
}
