import { usePermissions } from "@/lib/permissions";
import { useFeatureReadOnly } from "./featureEditing";
import {
  CheckCircle2,
  Cloud,
  Loader2,
  Lock,
  MinusCircle,
  Pencil,
  Plus,
  Server,
  Shield,
  XCircle,
} from "lucide-react";
import {
  BACKUP_DESTINATION_PREFIX_MAX_LENGTH,
  type BackupDestinationPrefixInvalidReason,
  deriveS3RegionFromEndpoint,
  normalizeBackupDestinationPrefix,
} from "@breeze/shared";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { i18n } from "@/lib/i18n";
import { ToggleRow, FieldError } from "./backupTabPrimitives";
import { CHIP_TONE } from "../../shared/chipTones";

/** The policy may be read-only, and so may be the destinations: they ask for their own permission. */
function useDestinationsReadOnly(): boolean {
  const policyReadOnly = useFeatureReadOnly();
  const { can } = usePermissions();
  return policyReadOnly || !can("backup", "write");
}

// ── Shared types ───────────────────────────────────────────────────────────────
export type BackupProvider = "s3" | "local";

export type BackupConfig = {
  id: string;
  name: string;
  provider: string;
  enabled: boolean;
  /** The org's default destination (org-default sentinel + partner-wide policies resolve to this). */
  isDefault?: boolean;
  details: Record<string, unknown>;
  encryption?: {
    enabled?: boolean;
    status?: string;
    mode?: string;
    reason?: string;
  } | null;
  providerCapabilities?: {
    objectLock: {
      supported: boolean;
      checkedAt: string;
      error: string | null;
    };
  } | null;
  /** Absent on an older API; null when not tested since the outcome is kept. */
  lastTest?: {
    status: "success" | "failed" | "unsupported";
    reason: string | null;
    checkedAt: string;
  } | null;
  createdAt: string;
  updatedAt: string;
};

const TEST_REASONS = [
  "host_not_found",
  "refused",
  "unreachable",
  "timeout",
  "certificate",
  "access_denied",
  "bucket_not_found",
];

/** Why a connection test failed, in words; null when the server names no known reason. */
export function testReasonText(reason: unknown): string | null {
  return typeof reason === "string" && TEST_REASONS.includes(reason)
    ? i18n.t(
        /* i18n-dynamic */ `policies:configurationPolicies.featureTabs.backupTab.testReason.${reason}`,
      )
    : null;
}

// All state for the create/edit destination sub-form lives in one object so it
// can never leak into policy-settings state (the s3Prefix bug class, 7db8b7c14).
export type ConfigFormState = {
  name: string;
  provider: BackupProvider;
  bucket: string;
  region: string;
  regionTouched: boolean;
  accessKey: string;
  secretKey: string;
  endpoint: string;
  prefix: string;
  localPath: string;
  encryption: boolean;
  // SSE settings carried through edits so a rename/region fix never strips
  // serverSideEncryption/kmsKeyId from an encrypted config (the API's
  // preserveSecretFields only re-merges secret keys, and its encryption
  // re-check 400s when they go missing). Enabling encryption on a config
  // without an algorithm defaults to SSE-S3 (AES256) — the only mode the
  // API can enforce without a KMS key.
  sseAlgorithm: string | null;
  kmsKeyId: string | null;
  isDefault: boolean;
};

export const emptyConfigForm: ConfigFormState = {
  name: "",
  provider: "s3",
  bucket: "",
  region: "us-east-1",
  regionTouched: false,
  accessKey: "",
  secretKey: "",
  endpoint: "",
  prefix: "",
  localPath: "/var/backups/breeze",
  encryption: false,
  sseAlgorithm: null,
  kmsKeyId: null,
  isDefault: false,
};

// ── Key prefix validation (#7081) ──────────────────────────────────────────────
// An S3 destination's prefix relocates its new snapshots to
// `<prefix>/snapshots/`. The rules are the shared validator's, the same ones
// the API applies on save and at backup time.
function prefixReasonMessage(reason: BackupDestinationPrefixInvalidReason): string {
  switch (reason) {
    case "too_long":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.backupTab.keyPrefixInvalidTooLong",
        { max: BACKUP_DESTINATION_PREFIX_MAX_LENGTH },
      );
    case "empty_or_dot_segment":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.backupTab.keyPrefixInvalidSegment",
      );
    case "reserved_segment":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.backupTab.keyPrefixInvalidReserved",
      );
    case "unsafe_characters":
    case "not_a_string":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.backupTab.keyPrefixInvalidCharacters",
      );
  }
}

/** The form's key-prefix error, localized; null when valid or not an S3 destination. */
export function destinationPrefixError(form: ConfigFormState): string | null {
  if (form.provider !== "s3") return null;
  const result = normalizeBackupDestinationPrefix(form.prefix);
  return result.ok ? null : prefixReasonMessage(result.reason);
}

export type DestinationMode = "select" | "create" | "edit";

/** "unsupported": the server does not test this destination (not a failure). */
export type TestStatus = "idle" | "testing" | "success" | "failed" | "unsupported";

// ── Capability helpers (also used by the Protection section) ───────────────────
export function getObjectLockCapability(config?: BackupConfig | null) {
  return config?.providerCapabilities?.objectLock ?? null;
}

export function supportsProviderImmutability(
  config?: BackupConfig | null,
): boolean {
  return (
    config?.provider === "s3" &&
    getObjectLockCapability(config)?.supported === true
  );
}

export function capabilitySummary(config?: BackupConfig | null): string {
  if (!config) {
    return i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.capabilitySelectConfig",
    );
  }
  const capability = getObjectLockCapability(config);
  if (config.provider !== "s3") {
    return i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.capabilityS3Only",
    );
  }
  if (!capability) {
    return i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.capabilityRunTest",
    );
  }
  if (capability.supported) {
    return i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.capabilityVerifiedOn",
      { date: formatDateTime(capability.checkedAt) },
    );
  }
  return (
    testReasonText(config.lastTest?.reason) ??
    (config.lastTest?.status === "success" ? undefined : capability.error) ??
    i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.capabilityUnavailable",
    )
  );
}

export function providerLabel(provider: string): string {
  if (provider === "local") return i18n.t("backup:deviceVaultStatus.types.local");
  return provider === "s3" ? "Amazon S3" : provider;
}

function objectLockText(config: BackupConfig): string {
  if (config.provider !== "s3") {
    return i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.notSupported",
    );
  }
  const capability = getObjectLockCapability(config);
  if (!capability) {
    return i18n.t(
      "policies:configurationPolicies.featureTabs.backupTab.untested",
    );
  }
  return capability.supported
    ? i18n.t("policies:configurationPolicies.featureTabs.backupTab.verified")
    : i18n.t(
        "policies:configurationPolicies.featureTabs.backupTab.unavailable",
      );
}

// ── Result of a connection test ────────────────────────────────────────────────
// Always there, so that a screen reader hears the text arrive. It has a
// line of its own under the buttons: they keep their place when it appears.
function TestResult({ status }: { status: TestStatus }) {
  return (
    <span
      role="status"
      data-testid="backup-destination-test-result"
      className="inline-flex items-center gap-1 self-end text-xs text-muted-foreground empty:sr-only"
    >
      {status === "testing" && (
        <>
          <Loader2 className="h-3 w-3 animate-spin" />
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.testing2")}
        </>
      )}
      {status === "success" && (
        <>
          <CheckCircle2 className="h-3 w-3 text-success" />
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.connected")}
        </>
      )}
      {status === "failed" && (
        <>
          <XCircle className="h-3 w-3 text-destructive" />
          {i18n.t("policies:configurationPolicies.featureTabs.backupTab.failed2")}
        </>
      )}
      {status === "unsupported" && (
        <>
          <MinusCircle className="h-3 w-3" />
          {i18n.t(
            "policies:configurationPolicies.featureTabs.backupTab.notTestedHere",
          )}
        </>
      )}
    </span>
  );
}

// ── Destination card ───────────────────────────────────────────────────────────
function DestinationCard({
  config,
  selected,
  onSelect,
  onEdit,
  onTest,
  testStatus,
}: {
  config: BackupConfig;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onTest: () => void;
  testStatus: TestStatus;
}) {
  // A read-only viewer (#12469) gets no Edit or Test: Test writes a result.
  const readOnly = useDestinationsReadOnly();
  // A disabled destination says so: a failed test changes nothing for it.
  const testFailed = config.enabled && config.lastTest?.status === "failed";
  const detailLine =
    config.provider === "s3"
      ? [config.details.bucket, config.details.region]
          .filter((v): v is string => typeof v === "string" && v.length > 0)
          .join(" · ")
      : typeof config.details.path === "string"
        ? config.details.path
        : "";
  return (
    <label
      className={`relative flex cursor-pointer flex-col gap-2 rounded-md border p-3 transition ${
        selected
          ? "border-primary bg-primary/5 ring-1 ring-primary/40"
          : "border-muted hover:border-muted-foreground/30"
      }`}
    >
      <input
        type="radio"
        name="backupDestination"
        className="peer sr-only"
        checked={selected}
        onChange={onSelect}
        aria-label={config.name}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-md peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
      />
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {config.provider === "s3" ? (
            <Cloud className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <Server className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate text-sm font-medium">{config.name}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {config.isDefault === true && (
            <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary-ink">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.defaultBadge",
              )}
            </span>
          )}
          {config.encryption?.enabled === true &&
            config.encryption?.status !== "unsupported" && (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground/70 dark:text-muted-foreground">
              <Lock className="h-3 w-3" />
              {i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.encryptedBadge",
              )}
            </span>
          )}
          <span
            data-testid="backup-destination-state"
            title={
              config.lastTest ? formatDateTime(config.lastTest.checkedAt) : undefined
            }
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              testFailed
                ? CHIP_TONE.danger
                : config.enabled
                ? CHIP_TONE.success
                : CHIP_TONE.warning
            }`}
          >
            {testFailed
              ? i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.lastTestFailed",
                )
              : config.enabled
              ? i18n.t("common:states.active")
              : i18n.t("common:states.disabled")}
          </span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{providerLabel(config.provider)}</span>
        {detailLine && (
          <span className="truncate font-mono text-foreground/80">
            {detailLine}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {i18n.t(
            "policies:configurationPolicies.featureTabs.backupTab.objectLock",
          )}{" "}
          <span className="font-mono text-foreground/80">
            {objectLockText(config)}
          </span>
        </span>
        {selected && !readOnly && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                onEdit();
              }}
              data-feature-dirty-ignore
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition hover:bg-muted"
            >
              <Pencil className="h-3 w-3" />
              {i18n.t("common:actions.edit")}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                if (testStatus !== "testing") onTest();
              }}
              data-feature-dirty-ignore
              // `disabled` would drop the focus while it tests.
              aria-disabled={testStatus === "testing" || undefined}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              <Shield className="h-3 w-3" />
              {i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.test",
              )}
            </button>
          </div>
        )}
      </div>
      {selected && !readOnly && <TestResult status={testStatus} />}
    </label>
  );
}

// ── Main section ───────────────────────────────────────────────────────────────
export default function BackupDestinationSection({
  configs,
  configsLoading,
  selectedConfigId,
  onSelect,
  mode,
  onStartCreate,
  onCancelForm,
  onBeginEdit,
  form,
  onFormChange,
  fieldErrors,
  testStatus,
  testMessage,
  onTest,
  orgDefaultCard,
}: {
  configs: BackupConfig[];
  configsLoading: boolean;
  selectedConfigId: string;
  onSelect: (id: string) => void;
  mode: DestinationMode;
  onStartCreate: () => void;
  onCancelForm: () => void;
  onBeginEdit: (config: BackupConfig) => void;
  form: ConfigFormState;
  onFormChange: (patch: Partial<ConfigFormState>) => void;
  fieldErrors: Record<string, string>;
  testStatus: TestStatus;
  testMessage?: string;
  onTest: () => void;
  /** When set, renders an "Org default destination" card first in the grid. */
  orgDefaultCard?: {
    selected: boolean;
    onSelect: () => void;
    defaultName: string | null;
  };
}) {
  // A read-only viewer (#12469) gets no New destination: it opens a form whose
  // save creates a destination.
  const readOnly = useDestinationsReadOnly();
  const selectedConfig = configs.find((c) => c.id === selectedConfigId);
  const showForm = mode === "create" || mode === "edit";
  const prefixError = showForm ? destinationPrefixError(form) : null;

  if (configsLoading) {
    return (
      <div className="grid gap-3 sm:grid-cols-2" aria-hidden>
        {[0, 1].map((n) => (
          <div
            key={n}
            className="h-24 animate-pulse rounded-md border border-muted bg-muted/30"
          />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {configs.length === 0 && !showForm && (
        <div className="rounded-md border border-dashed p-4 text-sm">
          <p className="font-medium">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.backupTab.noDestinationsTitle",
            )}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.backupTab.noDestinationsBody",
            )}
          </p>
          {/* The grid's "New destination" tile only renders when destinations
              exist, so the empty state needs its own create action — without
              it an org with zero destinations has no way to make one (#8152). */}
          {!readOnly && (
            <button
              type="button"
              onClick={onStartCreate}
              data-feature-dirty-ignore
              data-testid="backup-destination-empty-create"
              className="mt-3 inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition hover:border-primary/40 hover:text-primary"
            >
              <Plus className="h-3.5 w-3.5" />
              {i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.newDestination",
              )}
            </button>
          )}
        </div>
      )}

      {/* The picker and the create/edit form are mutually exclusive: leaving the
          cards clickable while the form edits a specific config lets selection
          and edit target silently desync. */}
      {configs.length > 0 && !showForm && (
        <div className="grid gap-3 sm:grid-cols-2" role="radiogroup">
          {orgDefaultCard && (
            <label
              className={`relative flex cursor-pointer flex-col gap-1.5 rounded-md border p-3 transition ${
                orgDefaultCard.selected
                  ? "border-primary bg-primary/5 ring-1 ring-primary/40"
                  : "border-muted hover:border-muted-foreground/30"
              }`}
            >
              <input
                type="radio"
                name="backupDestination"
                className="peer sr-only"
                checked={orgDefaultCard.selected}
                onChange={orgDefaultCard.onSelect}
                aria-label={i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.orgDefaultCard",
                )}
              />
              <span
                aria-hidden
                className="pointer-events-none absolute inset-0 rounded-md peer-focus-visible:ring-2 peer-focus-visible:ring-ring"
              />
              <span className="text-sm font-medium">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.orgDefaultCard",
                )}
              </span>
              <span className="text-xs text-muted-foreground">
                {orgDefaultCard.defaultName
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.orgDefaultCardSet",
                      { name: orgDefaultCard.defaultName },
                    )
                  : i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.orgDefaultCardUnset",
                    )}
              </span>
            </label>
          )}
          {configs.map((config) => (
            <DestinationCard
              key={config.id}
              config={config}
              selected={config.id === selectedConfigId}
              onSelect={() => onSelect(config.id)}
              onEdit={() => onBeginEdit(config)}
              onTest={onTest}
              testStatus={config.id === selectedConfigId ? testStatus : "idle"}
            />
          ))}
          {!readOnly && (
            <button
              type="button"
              onClick={onStartCreate}
              data-feature-dirty-ignore
              className="flex min-h-24 flex-col items-center justify-center gap-1 rounded-md border border-dashed p-3 text-sm text-muted-foreground transition hover:border-primary/40 hover:text-primary"
            >
              <Plus className="h-4 w-4" />
              {i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.newDestination",
              )}
            </button>
          )}
        </div>
      )}

      {selectedConfig &&
        !showForm &&
        capabilitySummary(selectedConfig) !== testMessage && (
          <p className="text-xs text-muted-foreground">
            {capabilitySummary(selectedConfig)}
          </p>
        )}

      {testMessage && !showForm && (
        <div
          className={`rounded-md border px-3 py-2 text-xs ${
            testStatus === "failed"
              ? "border-destructive/40 bg-destructive/10 text-destructive-ink"
              : testStatus === "success"
                ? "border-success/40 bg-success/10 text-success-ink"
                : "bg-muted/40 text-muted-foreground"
          }`}
        >
          {testMessage}
        </div>
      )}

      {showForm && (
        <div className="space-y-4 rounded-md border bg-muted/20 p-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-medium">
                {mode === "edit"
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.editingStorageConfiguration",
                    )
                  : i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.newDestination",
                    )}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.destinationInfraNote",
                )}
              </p>
            </div>
            {(configs.length > 0 || mode === "edit") && (
              <button
                type="button"
                onClick={onCancelForm}
                className="shrink-0 text-xs text-primary hover:underline"
              >
                {i18n.t("common:actions.cancel")}
              </button>
            )}
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.configurationName",
              )}
            </label>
            <input
              value={form.name}
              onChange={(e) => onFormChange({ name: e.target.value })}
              placeholder={i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.eGProductionS3Backups",
              )}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
            <FieldError message={fieldErrors.configName} />
          </div>

          {/* Provider is immutable once created — hide the picker while editing */}
          {mode !== "edit" && (
            <div>
              <label className="text-xs font-medium text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.provider",
                )}
              </label>
              <div className="mt-2 grid gap-3 sm:grid-cols-2">
                {(
                  [
                    {
                      value: "s3" as const,
                      label: i18n.t(
                        "policies:configurationPolicies.featureTabs.backupTab.amazonS3S3Compatible",
                      ),
                      description: i18n.t(
                        "policies:configurationPolicies.featureTabs.backupTab.aWSS3MinIOWasabiBackblazeB2",
                      ),
                      icon: Cloud,
                    },
                    {
                      value: "local" as const,
                      label: i18n.t(
                        "policies:configurationPolicies.featureTabs.backupTab.localDiskDestination",
                      ),
                      description: i18n.t(
                        "policies:configurationPolicies.featureTabs.backupTab.localDiskOnDeviceDescription",
                      ),
                      icon: Server,
                    },
                  ] as const
                ).map((opt) => {
                  const Icon = opt.icon;
                  return (
                    <label
                      key={opt.value}
                      className={`flex cursor-pointer items-start gap-3 rounded-md border p-3 text-sm transition has-focus-visible:ring-2 has-focus-visible:ring-ring ${
                        form.provider === opt.value
                          ? "border-primary/40 bg-primary/10"
                          : "border-muted hover:border-muted-foreground/30"
                      }`}
                    >
                      <input
                        type="radio"
                        name="backupProvider"
                        value={opt.value}
                        checked={form.provider === opt.value}
                        onChange={() => onFormChange({ provider: opt.value })}
                        className="sr-only"
                      />
                      <Icon
                        className={`mt-0.5 h-5 w-5 shrink-0 ${form.provider === opt.value ? "text-primary" : "text-muted-foreground"}`}
                      />
                      <div>
                        <span className="font-medium text-foreground">
                          {opt.label}
                        </span>
                        <p className="text-xs text-muted-foreground">
                          {opt.description}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {form.provider === "s3" && (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.bucketName",
                    )}
                  </label>
                  <input
                    value={form.bucket}
                    onChange={(e) => onFormChange({ bucket: e.target.value })}
                    placeholder={i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.myBackupBucket",
                    )}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <FieldError message={fieldErrors.bucket} />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.region2",
                    )}
                  </label>
                  <input
                    value={form.region}
                    onChange={(e) =>
                      onFormChange({
                        region: e.target.value,
                        regionTouched: true,
                      })
                    }
                    placeholder={i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.usEast1",
                    )}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <FieldError message={fieldErrors.region} />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.accessKeyID",
                    )}
                  </label>
                  <input
                    value={form.accessKey}
                    onChange={(e) =>
                      onFormChange({ accessKey: e.target.value })
                    }
                    placeholder={i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.aKIA",
                    )}
                    autoComplete="off"
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.secretAccessKey",
                    )}
                  </label>
                  <input
                    type="password"
                    value={form.secretKey}
                    onChange={(e) =>
                      onFormChange({ secretKey: e.target.value })
                    }
                    placeholder={i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.secretKey",
                    )}
                    autoComplete="new-password"
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>
              </div>
              {mode === "edit" && (
                <p className="chart-legend-xs text-muted-foreground">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.backupTab.secretsUnchangedHint",
                  )}
                </p>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.pathPrefix",
                    )}
                    <span className="text-muted-foreground/60">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.backupTab.optional",
                      )}
                    </span>
                  </label>
                  <input
                    value={form.prefix}
                    onChange={(e) => onFormChange({ prefix: e.target.value })}
                    placeholder={i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.backupsBreeze",
                    )}
                    aria-invalid={prefixError ? true : undefined}
                    aria-describedby="backup-destination-prefix-help"
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <p
                    id="backup-destination-prefix-help"
                    className="mt-1 chart-legend-xs text-muted-foreground"
                  >
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.keyPrefixHelp",
                    )}
                  </p>
                  <FieldError message={prefixError ?? undefined} />
                </div>
                <div>
                  <label className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.customEndpoint",
                    )}
                    <span className="text-muted-foreground/60">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.backupTab.optional2",
                      )}
                    </span>
                  </label>
                  <input
                    value={form.endpoint}
                    onChange={(e) => {
                      const value = e.target.value;
                      // Providers like Backblaze B2 encode the signing region
                      // in the endpoint — fill it in unless the user set one.
                      const derived = deriveS3RegionFromEndpoint(value);
                      if (
                        derived &&
                        (!form.regionTouched || !form.region.trim())
                      ) {
                        onFormChange({ endpoint: value, region: derived });
                      } else {
                        onFormChange({ endpoint: value });
                      }
                    }}
                    placeholder={i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.httpsS3UsWest002Backblazeb2Com",
                    )}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <p className="mt-1 chart-legend-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.backupTab.forMinIOWasabiBackblazeB2Etc",
                    )}
                  </p>
                </div>
              </div>
            </div>
          )}

          {form.provider === "local" && (
            <div>
              <label className="text-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.backupPath",
                )}
              </label>
              <input
                value={form.localPath}
                onChange={(e) => onFormChange({ localPath: e.target.value })}
                placeholder={i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.localPathExample",
                )}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 font-mono text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <p className="mt-1 chart-legend-xs text-muted-foreground">
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.backupTab.localPathAttachedDiskHelp",
                )}
              </p>
              <FieldError message={fieldErrors.localPath} />
            </div>
          )}

          {/* Encryption is enforceable only for S3 (SSE); the API rejects it for
              local paths, so don't offer a control that can never save. */}
          {form.provider === "s3" && (
            <ToggleRow
              label={i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.encryptionLabel",
              )}
              description={i18n.t(
                "policies:configurationPolicies.featureTabs.backupTab.encryptionDescription",
              )}
              checked={form.encryption}
              onChange={(checked) => onFormChange({ encryption: checked })}
            />
          )}

          <ToggleRow
            label={i18n.t(
              "policies:configurationPolicies.featureTabs.backupTab.setAsOrgDefault",
            )}
            description={i18n.t(
              "policies:configurationPolicies.featureTabs.backupTab.setAsOrgDefaultHint",
            )}
            checked={form.isDefault}
            onChange={(checked) => onFormChange({ isDefault: checked })}
          />
        </div>
      )}
    </div>
  );
}
