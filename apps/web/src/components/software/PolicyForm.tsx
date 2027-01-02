import { useEffect, useState } from "react";
import { useForm, useFieldArray } from "react-hook-form";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SOFTWARE_POLICY_NEW_GRACE_PERIOD_HOURS } from "@breeze/shared";
import { i18n } from "@/lib/i18n";
import { fetchWithAuth } from "../../stores/auth";
import { useRead } from "../shared/states";
import { readPolicyCoverage } from "./policyCoverageReads";
const softwareRuleSchema = z.object({
  name: z.string().min(1, { error: () => i18n.t("policies:software.policyForm.softwareNameIsRequiredForAllRules") }).max(500),
  vendor: z.string().max(200).optional().or(z.literal("")),
  // Blocklist only: uninstall the title wherever this list finds it (keep removing).
  autoRemove: z.boolean().optional(),
  minVersion: z.string().max(100).optional().or(z.literal("")),
  maxVersion: z.string().max(100).optional().or(z.literal("")),
  reason: z.string().max(1000).optional().or(z.literal("")),
  // Links this rule to a software-catalog item so an armed autoInstall
  // policy has something concrete to install (#5509). Empty string = no
  // link, matching the other optional string fields' convention above.
  catalogId: z.string().optional().or(z.literal("")),
  // Allowlist only: permit the title where installed, require it nowhere.
  permittedOnly: z.boolean().optional(),
  // Hidden pass-through (no UI): a name taken from inventory is matched
  // literally. Kept in the schema so a load and save does not strip it.
  literalName: z.boolean().optional(),
  // Form only (not sent): a title that was put in from the inventory (#15264).
  addedTitle: z.boolean().optional(),
});
const policyFormSchema = z.object({
  name: z.string().min(1, { error: () => i18n.t("policies:software.policyForm.nameMissing") }).max(200),
  description: z.string().max(4000).optional().or(z.literal("")),
  mode: z.enum(["allowlist", "blocklist", "audit"]),
  // Ownership axis (#2126, mirrors config policies #1724): 'partner' =
  // partner-wide / all-orgs template. Only surfaced on create for
  // partner-scope users (showOwnerScope); the server derives the partner
  // from the caller's own token.
  ownerScope: z.enum(["organization", "partner"]).optional(),
  software: z
    .array(softwareRuleSchema)
    .min(1, { error: () => i18n.t("policies:software.policyForm.atLeastOneRule") }),
  allowUnknown: z.boolean().optional(),
  enforceMode: z.boolean(),
  autoUninstall: z.boolean().optional(),
  // Arms desired-state install remediation (#5505). Only meaningful on an
  // allowlist policy — 'missing' violations, the only kind autoInstall acts
  // on, are only ever emitted for allowlist rule mismatches.
  autoInstall: z.boolean().optional(),
  gracePeriod: z.coerce.number().int().min(0).max(2160).optional(),
});
// Executable rules, and approved or denied titles, stay when the form is saved,
// so a policy that has them needs no software rule.
const keptRulesPolicyFormSchema = policyFormSchema.extend({
  software: z.array(softwareRuleSchema),
});
export type PolicyFormValues = z.infer<typeof policyFormSchema>;
export type CatalogOption = { id: string; name: string; vendor?: string };
type DryRunState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; eligibleDeviceCount: number }
  | { status: "unavailable" };
type PolicyFormProps = {
  onSubmit?: (values: PolicyFormValues) => void | Promise<void>;
  onCancel?: () => void;
  defaultValues?: Partial<PolicyFormValues>;
  submitLabel?: string;
  loading?: boolean;
  /** Show the ownership-scope selector (create-only, partner-scope users). */
  showOwnerScope?: boolean;
  /** Existing policy id when editing — undefined while creating (#5509).
   *  Feeds the install dry-run preview; a brand-new policy has no id to
   *  query yet. */
  policyId?: string;
  /** How many executable rules the stored policy has. The form shows the number
   *  only; it does not edit the rules or send them. */
  executableRuleCount?: number;
  /** The stored rules of the policy. The form counts `approved` and `denied`,
   *  the opposite answers beside the software rules; it does not edit or send
   *  them. While there are any, the server refuses a change of mode. */
  keptRules?: { approved?: unknown[]; denied?: unknown[] };
  /** Why the API refused automatic uninstall in the last save, shown at the option. */
  autoUninstallError?: string | null;
  /** The name of the organization that owns the policy; null for one of all
   *  organizations. Left out while the owner is chosen here, or has no known name. */
  ownerName?: string | null;
  /** What "This organization only" means, by name. */
  organizationName?: string;
  /** Told which owner a new policy gets: the packages depend on it. */
  onOwnerScopeChange?: (scope: PolicyFormValues["ownerScope"]) => void;
  /** The number of devices counts only those the person can see, and there may
   *  be others. */
  reachIsLeast?: boolean;
  /** The packages that the policy's owner can install (usePolicyCatalog); an
   *  empty array degrades the picker to "no catalog items" rather than blocking
   *  the form (#5509). */
  catalogItems?: CatalogOption[];
  /** True when the catalog fetch failed. An empty picker then means "we could
   *  not load it", not "this org has no catalog items" — the two must not look
   *  alike, or the authoring warning blames the operator for a broken feed. */
  catalogUnavailable?: boolean;
  /** The catalog has more packages than `catalogItems`; the picker says so. */
  catalogTruncated?: boolean;
  /** The packages are still being read. */
  catalogLoading?: boolean;
  /** Shows the policy without a way to change or save it. */
  readOnly?: boolean;
  /** Told when closing the form would, or would no longer, lose something. */
  onDirtyChange?: (dirty: boolean) => void;
  /** True when the person holds devices.execute, which turning on "Uninstall
   *  when found" for a rule, or "Auto-uninstall" for a blocklist, needs. UX
   *  only: the server re-checks. */
  canArmRemoval?: boolean;
};
export default function PolicyForm({
  onSubmit,
  onCancel,
  defaultValues,
  submitLabel = "Save Policy",
  loading,
  showOwnerScope = false,
  policyId,
  executableRuleCount = 0,
  keptRules,
  autoUninstallError = null,
  catalogItems = [],
  catalogUnavailable = false,
  canArmRemoval = false,
  catalogTruncated = false,
  catalogLoading = false,
  ownerName,
  organizationName,
  onOwnerScopeChange,
  reachIsLeast = false,
  readOnly = false,
  onDirtyChange,
}: PolicyFormProps) {
  useTranslation("policies");
  const approvedCount = keptRules?.approved?.length ?? 0;
  const deniedCount = keptRules?.denied?.length ?? 0;
  const modeFixed = approvedCount + deniedCount > 0;
  const needsSoftwareRule = executableRuleCount === 0 && !modeFixed;
  const {
    register,
    handleSubmit,
    control,
    watch,
    getValues,
    setValue,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<PolicyFormValues>({
    resolver: zodResolver(
      needsSoftwareRule ? policyFormSchema : keptRulesPolicyFormSchema,
    ) as never,
    defaultValues: {
      name: "",
      description: "",
      mode: "blocklist",
      software: [
        {
          name: "",
          vendor: "",
          minVersion: "",
          maxVersion: "",
          reason: "",
          catalogId: "",
        },
      ],
      allowUnknown: false,
      enforceMode: false,
      autoUninstall: false,
      autoInstall: false,
      gracePeriod: SOFTWARE_POLICY_NEW_GRACE_PERIOD_HOURS,
      ...defaultValues,
    },
  });
  const { fields, append, remove } = useFieldArray({
    control,
    name: "software",
  });
  const [permittedCleared, setPermittedCleared] = useState(false);
  const watchMode = watch("mode");
  const watchEnforceMode = watch("enforceMode");
  const watchAutoInstall = watch("autoInstall");
  const watchAutoUninstall = watch("autoUninstall");
  // The API asks for devices.execute where the policy uninstalls by itself: a
  // blocklist, an allowlist that does not allow unknown software, and any
  // allowlist with denied titles, which it uninstalls also when unknown
  // software is allowed.
  const watchAllowUnknown = watch("allowUnknown");
  const autoUninstallNeedsPermission =
    !canArmRemoval &&
    (watchMode === "blocklist" ||
      (watchMode === "allowlist" && (!watchAllowUnknown || deniedCount > 0)));
  const showAutoUninstallError = !!autoUninstallError && !!watchAutoUninstall;
  const watchSoftware = watch("software");
  const catalogOptions = (linked?: string) => [
    ...(linked && !catalogItems.some((item) => item.id === linked)
      ? [{ id: linked, label: i18n.t("policies:software.policyForm.catalogLinkNotListed") }]
      : []),
    ...catalogItems.map(({ id, name, vendor }) => ({ id, label: vendor ? `${name} (${vendor})` : name })),
  ];
  // Deliberately NOT memoised: react-hook-form mutates the watched array in
  // place, so its identity is stable across edits and a useMemo keyed on it
  // would serve a stale count after a catalog link is chosen (#5509).
  const rulesWithoutCatalog = watchSoftware.filter(
    (rule) => !rule.catalogId,
  ).length;
  const watchOwnerScope = watch("ownerScope");
  useEffect(() => onOwnerScopeChange?.(watchOwnerScope), [watchOwnerScope, onOwnerScopeChange]);
  const [dryRun, setDryRun] = useState<DryRunState>({ status: "idle" });
  useEffect(() => {
    if (
      !policyId ||
      watchMode !== "allowlist" ||
      !watchEnforceMode ||
      !watchAutoInstall
    ) {
      return;
    }
    let cancelled = false;
    setDryRun({ status: "loading" });
    (async () => {
      try {
        // The preview is advisory only and never blocks arming: any non-2xx
        // (including a 404) degrades to "unavailable". The real blast-radius
        // bound is the worker's per-pass install cap, not this number.
        const response = await fetchWithAuth(
          `/software-policies/${policyId}/install-preview`,
        );
        if (cancelled) return;
        if (!response.ok) {
          setDryRun({ status: "unavailable" });
          return;
        }
        const payload = await response.json();
        const count = Number(
          (payload as { eligibleDeviceCount?: unknown })?.eligibleDeviceCount,
        );
        if (cancelled) return;
        if (!Number.isFinite(count)) {
          setDryRun({ status: "unavailable" });
          return;
        }
        setDryRun({ status: "ready", eligibleDeviceCount: count });
      } catch (err) {
        // The UI says "unavailable" honestly either way, but without a log a
        // genuinely 500ing endpoint is indistinguishable from an unshipped one.
        console.warn(
          "[PolicyForm] install-preview dry run failed; showing it as unavailable:",
          err,
        );
        if (!cancelled) setDryRun({ status: "unavailable" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [policyId, watchMode, watchEnforceMode, watchAutoInstall]);
  useEffect(() => onDirtyChange?.(isDirty), [isDirty, onDirtyChange]);
  // Enforce and Auto-uninstall reach the devices the policy wins on. The install
  // preview counts only missing software, so it cannot answer for them.
  const reach = useRead(policyId && watchEnforceMode ? policyId : null, readPolicyCoverage);
  const isLoading = loading ?? isSubmitting;
  return (
    <form
      onSubmit={handleSubmit(async (values) => {
        await onSubmit?.(values);
      })}
    >
      <fieldset disabled={readOnly} className="min-w-0 space-y-4">
      {!showOwnerScope && ownerName !== undefined && (
        <p className="break-words text-sm text-muted-foreground" data-testid="software-policy-owner-name">
          {i18n.t("common:labels.organization")}:{" "}
          <span className="font-medium text-foreground">
            {ownerName ?? i18n.t("policies:software.policyForm.allOrganizations")}
          </span>
        </p>
      )}
      {/* Ownership scope — partner-scope creators only (#2126) */}
      {showOwnerScope && (
        <fieldset
          className="space-y-2 rounded-md border p-4"
          data-testid="software-policy-owner"
        >
          <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
            {i18n.t("policies:software.policyForm.scope")}
          </legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              value="partner"
              {...register("ownerScope")}
              data-testid="software-policy-owner-partner"
            />
            {i18n.t("policies:software.policyForm.allOrganizations")}
            <span className="text-muted-foreground">
              {i18n.t("policies:software.policyForm.partnerWideTemplate")}
            </span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="radio"
              value="organization"
              {...register("ownerScope")}
              data-testid="software-policy-owner-org"
            />
            {i18n.t("policies:software.policyForm.thisOrganizationOnly")}
            {organizationName ? ` (${organizationName})` : ""}
          </label>
        </fieldset>
      )}

      {/* Basic Info */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <label htmlFor="policy-name" className="text-sm font-medium">
            {i18n.t("policies:software.policyForm.policyName")}
          </label>
          <input
            id="policy-name"
            placeholder={i18n.t(
              "policies:software.policyForm.eGBlockUnauthorizedSoftware",
            )}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register("name")}
          />
          {errors.name && (
            <p className="text-sm text-destructive">{errors.name.message}</p>
          )}
        </div>

        <div className="space-y-2">
          <label htmlFor="policy-mode" className="text-sm font-medium">
            {i18n.t("policies:software.policyForm.mode")}
          </label>
          <select
            id="policy-mode"
            aria-describedby={modeFixed ? "policy-mode-fixed-note" : undefined}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register("mode", {
              onChange: (event: { target: { value: string } }) => {
                const rules = getValues("software") ?? [];
                if (event.target.value === "allowlist") {
                  // Otherwise a title added from the inventory would be required on every device.
                  rules.forEach((rule, i) => {
                    if (rule?.addedTitle) setValue(`software.${i}.permittedOnly`, true);
                  });
                  setPermittedCleared(false);
                  return;
                }
                // "Permitted, not required" only exists on allowlist rules.
                let cleared = false;
                rules.forEach((rule, i) => {
                  if (rule?.permittedOnly) {
                    // An added title gets it back with the mode.
                    if (!rule.addedTitle) cleared = true;
                    setValue(`software.${i}.permittedOnly`, false);
                  }
                });
                setPermittedCleared(cleared);
              },
            })}
          >
            <option value="blocklist" disabled={modeFixed && defaultValues?.mode !== "blocklist"}>
              {i18n.t("policies:software.policyForm.blocklist")}
            </option>
            <option value="allowlist" disabled={modeFixed && defaultValues?.mode !== "allowlist"}>
              {i18n.t("policies:software.policyForm.allowlist")}
            </option>
            <option value="audit" disabled={modeFixed && defaultValues?.mode !== "audit"}>
              {i18n.t("policies:software.policyForm.auditOnly")}
            </option>
          </select>
          {modeFixed && (
            <p
              id="policy-mode-fixed-note"
              className="text-xs text-muted-foreground"
              data-testid="policy-mode-fixed-note"
            >
              {i18n.t("policies:software.policyForm.modeFixedByAnswers")}
            </p>
          )}
        </div>

        <div className="space-y-1 md:col-span-2">
          <label htmlFor="policy-description" className="text-sm font-medium">
            {i18n.t("common:labels.description")}
          </label>
          <input
            id="policy-description"
            placeholder={i18n.t(
              "policies:software.policyForm.describeThePurposeOfThisPolicy",
            )}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            {...register("description")}
          />
        </div>
      </div>

      {/* Software Rules */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">
            {i18n.t("policies:software.policyForm.softwareRules")}
            <span className="ml-2 font-normal text-xs text-muted-foreground">
              (
              {watchMode === "allowlist"
                ? i18n.t("policies:software.policyForm.allow")
                : watchMode === "blocklist"
                  ? i18n.t("policies:software.policyForm.block")
                  : i18n.t("policies:software.policyForm.audit")}
              )
            </span>
          </h3>
          <button
            type="button"
            onClick={() =>
              append({
                name: "",
                vendor: "",
                minVersion: "",
                maxVersion: "",
                reason: "",
                catalogId: "",
              })
            }
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
          >
            <Plus className="h-3 w-3" />
            {i18n.t("common:actions.add")}
          </button>
        </div>

        {(errors.software?.root ?? errors.software)?.message && (
          <p className="text-xs text-destructive">
            {(errors.software?.root ?? errors.software)?.message}
          </p>
        )}

        {fields.length > 0 ? (
          <div className="space-y-2">
            {fields.map((field, index) => (
              <div
                key={field.id}
                className="flex items-center gap-2 rounded-md border bg-muted/20 px-3 py-2"
              >
                <div className="flex-1 grid gap-2 sm:grid-cols-2 md:grid-cols-6">
                  <input
                    placeholder={i18n.t("policies:software.policyForm.name")}
                    className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`software.${index}.name`)}
                  />
                  <input
                    placeholder={i18n.t("policies:software.policyForm.vendor")}
                    className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`software.${index}.vendor`)}
                  />
                  <input
                    placeholder={i18n.t("policies:software.policyForm.minVer")}
                    className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`software.${index}.minVersion`)}
                  />
                  <input
                    placeholder={i18n.t("policies:software.policyForm.maxVer")}
                    className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`software.${index}.maxVersion`)}
                  />
                  <input
                    placeholder={i18n.t("policies:software.policyForm.reason")}
                    className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    {...register(`software.${index}.reason`)}
                  />
                  <select
                    className="h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    title={i18n.t("policies:software.policyForm.catalogLink")}
                    data-testid={`software-rule-catalog-${index}`}
                    {...register(`software.${index}.catalogId`)}
                  >
                    <option value="">
                      {i18n.t("policies:software.policyForm.catalogLinkNone")}
                    </option>
                    {/* A link stays in sight without its package in the list. One keyed array: when the
                        list arrives, the browser keeps the chosen option instead of falling back to None. */}
                    {catalogOptions(watchSoftware[index]?.catalogId).map((item) => (
                      <option key={item.id} value={item.id}>{item.label}</option>
                    ))}
                  </select>
                  {watchMode === "blocklist" && (
                    <div className="sm:col-span-2 md:col-span-6">
                      <label className="flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-border"
                          data-testid={`policy-rule-auto-remove-${index}`}
                          disabled={
                            !canArmRemoval && !watchSoftware[index]?.autoRemove
                          }
                          aria-describedby={
                            !canArmRemoval
                              ? `policy-rule-auto-remove-reason-${index}`
                              : undefined
                          }
                          {...register(`software.${index}.autoRemove`)}
                        />
                        <span>
                          {i18n.t("policies:software.policyForm.autoRemove")}
                          <span className="ml-1 text-muted-foreground">
                            {i18n.t(
                              "policies:software.policyForm.autoRemoveHelp",
                            )}
                          </span>
                        </span>
                      </label>
                      {/* Shown on an armed rule too: editing its name, vendor
                          or versions re-arms it, which also needs execute. */}
                      {!canArmRemoval && (
                        <p
                          id={`policy-rule-auto-remove-reason-${index}`}
                          data-testid={`policy-rule-auto-remove-reason-${index}`}
                          className="text-xs text-muted-foreground"
                        >
                          {i18n.t("errors:ARM_REMOVE_EXECUTE_DENIED")}
                        </p>
                      )}
                    </div>
                  )}
                  {watchMode === "allowlist" && (
                    <label className="flex items-center gap-2 text-xs sm:col-span-2 md:col-span-6">
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded border-border"
                        data-testid={`policy-rule-permitted-${index}`}
                        {...register(`software.${index}.permittedOnly`)}
                      />
                      <span>
                        {i18n.t("policies:software.policyForm.permittedOnly")}
                        <span className="ml-1 text-muted-foreground">
                          {i18n.t(
                            "policies:software.policyForm.permittedOnlyHelp",
                          )}
                        </span>
                      </span>
                    </label>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => remove(index)}
                  disabled={fields.length <= 1 && needsSoftwareRule}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-muted text-destructive disabled:opacity-30"
                  title={i18n.t("policies:software.policyForm.removeRule")}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {errors.software &&
              !errors.software.root &&
              fields.some((_, i) => errors.software?.[i]?.name) && (
                <p className="text-xs text-destructive">
                  {i18n.t(
                    "policies:software.policyForm.softwareNameIsRequiredForAllRules",
                  )}
                </p>
              )}
          </div>
        ) : (
          <div className="rounded-md border border-dashed p-4 text-center">
            <p className="text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.policyForm.noSoftwareRulesDefinedClickAddTo",
              )}
            </p>
          </div>
        )}

        {permittedCleared && watchMode !== "allowlist" && (
          <p
            className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700"
            data-testid="policy-permitted-cleared-note"
          >
            {i18n.t("policies:software.policyForm.permittedOnlyCleared")}
          </p>
        )}

        {executableRuleCount > 0 && (
          <p
            className="text-xs text-muted-foreground"
            data-testid="policy-executable-rules-note"
          >
            {watchMode === defaultValues?.mode
              ? i18n.t("policies:software.policyForm.executableRulesKept", {
                  count: executableRuleCount,
                })
              : i18n.t(
                  "policies:software.policyForm.executableRulesKeptNewMode",
                  { count: executableRuleCount },
                )}
          </p>
        )}

        {approvedCount > 0 && (
          <p
            className="text-xs text-muted-foreground"
            data-testid="policy-approved-rules-note"
          >
            {i18n.t("policies:software.policyForm.approvedRulesKept", {
              count: approvedCount,
            })}
          </p>
        )}
        {deniedCount > 0 && (
          <p
            className="text-xs text-muted-foreground"
            data-testid="policy-denied-rules-note"
          >
            {i18n.t("policies:software.policyForm.deniedRulesKept", {
              count: deniedCount,
            })}
          </p>
        )}

        {catalogLoading && (
          <p className="text-xs text-muted-foreground" role="status" data-testid="software-catalog-loading">
            {i18n.t("policies:software.policyForm.catalogLoading")}
          </p>
        )}

        {catalogTruncated && !catalogUnavailable && (
          <p className="text-xs text-muted-foreground" data-testid="software-catalog-truncated">
            {i18n.t("policies:software.policyForm.catalogTruncated", { count: catalogItems.length })}
          </p>
        )}

        {catalogUnavailable && (
          <p
            className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700"
            data-testid="software-catalog-unavailable"
          >
            {i18n.t("policies:software.policyForm.catalogUnavailable")}
          </p>
        )}

        {watchMode === "allowlist" && (
          <label className="flex items-center gap-2 px-1">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-border"
              {...register("allowUnknown")}
            />
            <span className="text-sm">
              {i18n.t(
                "policies:software.policyForm.allowUnknownSoftwareNotInTheAllowlist",
              )}
            </span>
          </label>
        )}
      </div>

      {/* Policy Settings */}
      <div className="rounded-md border bg-muted/20 p-3 space-y-3">
        <h3 className="text-sm font-semibold">
          {i18n.t("policies:software.policyForm.policySettings")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {i18n.t(
            "policies:software.policyForm.assignThisPolicyToDevicesViaConfiguration",
          )}
        </p>
        <div className="grid gap-3 md:grid-cols-2 items-center">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-border"
              {...register("enforceMode")}
            />
            <span className="text-sm">
              {i18n.t("policies:software.policyForm.enforceAutoRemediate")}
            </span>
          </label>

          {watchEnforceMode && (
            <div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-border"
                  data-testid="policy-auto-uninstall"
                  disabled={autoUninstallNeedsPermission && !watchAutoUninstall}
                  aria-invalid={showAutoUninstallError || undefined}
                  aria-describedby={
                    [
                      autoUninstallNeedsPermission && "policy-auto-uninstall-reason",
                      showAutoUninstallError && "policy-auto-uninstall-error",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  {...register("autoUninstall")}
                />
                <span className="text-sm">
                  {i18n.t("policies:software.policyForm.autoUninstall")}
                </span>
              </label>
              {showAutoUninstallError && (
                <p
                  id="policy-auto-uninstall-error"
                  data-testid="policy-auto-uninstall-error"
                  className="text-xs text-destructive"
                >
                  {autoUninstallError}
                </p>
              )}
              {/* Shown while the option is on too: a change that makes such a
                  policy uninstall more also needs execute. */}
              {autoUninstallNeedsPermission && (
                <p
                  id="policy-auto-uninstall-reason"
                  data-testid="policy-auto-uninstall-reason"
                  className="text-xs text-muted-foreground"
                >
                  {i18n.t("errors:ARM_REMOVE_EXECUTE_DENIED")}
                </p>
              )}
            </div>
          )}

          {watchEnforceMode && watchMode === "allowlist" && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-border"
                data-testid="policy-auto-install-checkbox"
                {...register("autoInstall")}
              />
              <span className="text-sm">
                {i18n.t("policies:software.policyForm.autoInstall")}
              </span>
            </label>
          )}
        </div>

        {watchEnforceMode && watchMode !== "audit" && (
          <p className="text-xs" role="status" data-testid="policy-enforce-reach">
            {!policyId
              ? i18n.t("policies:software.policyForm.reachNewPolicy")
              : reach.data
                ? i18n.t(
                    /* i18n-dynamic */ reachIsLeast ? "policies:software.policyForm.reachAtLeast" : "policies:software.policyForm.reach",
                    { count: reach.data.appliesToDeviceCount },
                  )
                : reach.error
                  ? i18n.t("policies:software.policyForm.reachUnavailable")
                  : i18n.t("policies:software.policyForm.reachLoading")}
          </p>
        )}

        {watchEnforceMode &&
          watchMode === "allowlist" &&
          watchAutoInstall &&
          rulesWithoutCatalog > 0 && (
            <p
              className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700"
              data-testid="autoinstall-catalog-warning"
            >
              {i18n.t("policies:software.policyForm.autoInstallCatalogWarning", {
                count: rulesWithoutCatalog,
                total: watchSoftware.length,
              })}
            </p>
          )}

        {watchEnforceMode && watchMode === "allowlist" && watchAutoInstall && (
          <div
            className="rounded-md border border-blue-500/30 bg-blue-500/5 px-3 py-2 text-xs"
            data-testid="autoinstall-dry-run"
          >
            {!policyId ? (
              <p className="text-muted-foreground">
                {i18n.t("policies:software.policyForm.dryRunNewPolicy")}
              </p>
            ) : dryRun.status === "loading" ? (
              <p className="text-muted-foreground">
                {i18n.t("policies:software.policyForm.dryRunLoading")}
              </p>
            ) : dryRun.status === "ready" && dryRun.eligibleDeviceCount === 0 ? (
              // The preview exposes only a count, not configuration-policy linkage.
              <p>
                {i18n.t("policies:software.policyForm.dryRunUnassigned")}{" "}
                <a
                  data-testid="autoinstall-assignment-link"
                  href="/configuration-policies"
                  className="text-primary underline underline-offset-2"
                >
                  {i18n.t("policies:software.policyForm.manageAssignments")}
                </a>
              </p>
            ) : dryRun.status === "ready" ? (
              <p>
                {i18n.t("policies:software.policyForm.dryRunResult", {
                  count: dryRun.eligibleDeviceCount,
                })}
              </p>
            ) : (
              <p className="text-muted-foreground">
                {i18n.t("policies:software.policyForm.dryRunUnavailable")}
              </p>
            )}
          </div>
        )}

        {watchEnforceMode && (
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <label
                htmlFor="grace-period"
                className="text-xs font-medium text-muted-foreground shrink-0"
              >
                {i18n.t("policies:software.policyForm.gracePeriodHours")}
              </label>
              <input
                id="grace-period"
                aria-describedby="policy-grace-period-help"
                type="number"
                min={0}
                max={2160}
                className="h-9 w-24 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register("gracePeriod")}
              />
              <span className="text-xs text-muted-foreground">
                {i18n.t("policies:software.policyForm.max2160h")}
              </span>
            </div>
            <p id="policy-grace-period-help" data-testid="policy-grace-period-help" className="text-xs text-muted-foreground">
              {i18n.t("policies:software.policyForm.gracePeriodHelp")}
            </p>
          </div>
        )}
      </div>

      </fieldset>

      {/* Form Actions */}
      <div className="flex justify-end gap-3 pt-6">
        <button
          type="button"
          onClick={onCancel}
          className="h-9 rounded-md border bg-background px-4 text-sm font-medium text-foreground transition hover:bg-muted"
        >
          {readOnly ? i18n.t("common:actions.close") : i18n.t("common:actions.cancel")}
        </button>
        {!readOnly && <button
          type="submit"
          disabled={isLoading}
          className="flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isLoading
            ? i18n.t("policies:software.policyForm.saving")
            : submitLabel}
        </button>}
      </div>
    </form>
  );
}
