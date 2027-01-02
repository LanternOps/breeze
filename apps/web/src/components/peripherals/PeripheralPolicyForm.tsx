import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { useFleetOrgOwner } from "@/hooks/useFleetOrgOwner";
import { useDefaultOwnerScope } from "@/hooks/useDefaultOwnerScope";
import { runAction, ActionError } from "@/lib/runAction";
import { allowedBy, type PeripheralIdentity, type PeripheralPolicy } from "./peripheralView";
import PeripheralPolicyTargets, { NO_TARGETS, storedTargets, targetBody, targetSummary, type PolicyTargets } from "./PeripheralPolicyTargets";
import { useOrgStore } from "../../stores/orgStore";
import { useTranslation } from "react-i18next";
import { surfaceSyncWarning } from "../dnsSecurity/syncWarning";
import { useUnsavedForm } from "../settings/unsavedForms";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { Drawer } from "../shared/Drawer";

type ExceptionRule = {
  vendor: string;
  product: string;
  serialNumber: string;
  allow: boolean;
  reason: string;
  expiresAt: string;
  /** Filled in from an event; never sent. */
  fromEvent?: true;
};

type PeripheralPolicyFormProps = {
  policy?: PeripheralPolicy | null;
  /** A peripheral to fill in as a new exception that allows it, unless the policy allows it already. */
  allow?: PeripheralIdentity;
  /** Said beside what was filled in. */
  allowNote?: string;
  onClose: (refresh?: boolean) => void;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** UTC ISO instant → `YYYY-MM-DDTHH:mm` in the browser's local zone (what datetime-local shows). */
function isoToLocalInput(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** datetime-local value (browser local time) → UTC ISO instant; "" when empty/invalid. */
function localInputToIso(value: string): string {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

const emptyException = (): ExceptionRule => ({
  vendor: "",
  product: "",
  serialNumber: "",
  allow: true,
  reason: "",
  expiresAt: "",
});

export default function PeripheralPolicyForm({
  policy,
  allow,
  allowNote,
  onClose,
}: PeripheralPolicyFormProps) {
  const { t } = useTranslation("peripherals");
  const isEdit = !!policy?.id;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  // Ownership axis (#2131, mirrors software PolicyForm #2126): partner-scope
  // creators may own the policy partner-wide ("all orgs"). Gate on the JWT
  // scope; default to partner-wide when viewing All orgs. Create-only.
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const [ownerScope, setOwnerScope] = useState<"organization" | "partner">(
    defaultOwnerScope,
  );
  // An org-owned create must name its org in the body (#8338). Same hook as the
  // DNS integration and device group create forms (#3563).
  const fleet = useFleetOrgOwner();

  const [name, setName] = useState(policy?.name ?? "");
  const [deviceClass, setDeviceClass] = useState(
    policy?.deviceClass ?? "storage",
  );
  const [action, setAction] = useState(policy?.action ?? "block");
  const [isActive, setIsActive] = useState(policy?.isActive ?? true);
  const [storedExceptions] = useState<ExceptionRule[]>(() =>
    (policy?.exceptions ?? []).map((e) => ({
      vendor: String(e.vendor ?? ""),
      product: String(e.product ?? ""),
      serialNumber: String(e.serialNumber ?? ""),
      // The agent wants an outright `true`: without one the exception allows nothing.
      allow: e.allow === true,
      reason: String(e.reason ?? ""),
      expiresAt: e.expiresAt ? String(e.expiresAt) : "",
    })));
  const [allowed] = useState(() => (allow ? allowedBy(policy?.exceptions, allow) : -1));
  const [exceptions, setExceptions] = useState<ExceptionRule[]>(() => (allow && allowed === -1
    ? [...storedExceptions, { ...emptyException(), vendor: allow.vendor ?? "", product: allow.product ?? "", serialNumber: allow.serialNumber ?? "", fromEvent: true }]
    : storedExceptions));

  // What the exceptions do for the peripheral of the event, told from what the fields hold now.
  const eventNote = (): string[] => {
    if (!allow) return [];
    // As they would be saved: a field of blanks only is not sent.
    const now = exceptions.map((ex) => ({
      ...ex, vendor: ex.vendor.trim() && ex.vendor, product: ex.product.trim() && ex.product, serialNumber: ex.serialNumber.trim() && ex.serialNumber,
    }));
    const allows = allowedBy(now, allow);
    const filled = now.findIndex((ex) => ex.fromEvent);
    const lines = filled === -1 ? [] : [t("peripheralPolicyForm.fromEvent.filled", { number: filled + 1 })];
    if (allows === -1) return [...lines, t("peripheralPolicyForm.fromEvent.noMatch")];
    // Said of the exception that was there, and only while nobody changed it.
    if (allowed !== -1 && JSON.stringify(exceptions[allows]) === JSON.stringify(storedExceptions[allowed])) {
      return [t("peripheralPolicyForm.fromEvent.already", { number: allows + 1 })];
    }
    const by = filled !== -1 && allowedBy([now[filled]!], allow) !== -1 ? filled : allows;
    if (by !== filled) lines.push(t("peripheralPolicyForm.fromEvent.matches", { number: by + 1 }));
    const { vendor, product, serialNumber } = now[by]!;
    const reach = serialNumber ? "one" : vendor && product ? "vendorProduct" : product ? "product" : "vendor";
    return [...lines, t(/* i18n-dynamic */ `peripheralPolicyForm.fromEvent.allows.${reach}`, { vendor, product })];
  };

  // Only a policy of one organization is aimed here; one for all organizations keeps its targets.
  const organizations = useOrgStore((s) => s.organizations);
  const targetOrgId = isEdit ? policy?.orgId ?? null : ownerScope === "organization" ? fleet.orgId || null : null;
  const [openedTargets] = useState<PolicyTargets>(() => (policy ? storedTargets(policy) : NO_TARGETS));
  // With the organization they are of: another organization has other sites, groups and devices.
  const [aimed, setAimed] = useState({ orgId: targetOrgId, targets: openedTargets });
  const targets = aimed.orgId === targetOrgId ? aimed.targets
    // The kind stays chosen: falling back to all devices would aim the policy wider than was asked for.
    : { ...NO_TARGETS, type: targetOrgId && aimed.orgId ? aimed.targets.type : NO_TARGETS.type };
  const enteredTargets = JSON.stringify(targetBody(targets));
  const targetsChanged = enteredTargets !== JSON.stringify(targetBody(openedTargets));

  const entered = JSON.stringify([ownerScope, fleet.orgId, name, deviceClass, action, isActive, exceptions, enteredTargets]);
  // What was filled in from an event is not stored yet: it counts as entered.
  const [opened] = useState(() => JSON.stringify([ownerScope, fleet.orgId, name, deviceClass, action, isActive, storedExceptions, enteredTargets]));
  const enteredExceptions = JSON.stringify(exceptions);
  const [openedExceptions] = useState(() => JSON.stringify(storedExceptions));
  // The server keeps the stored list when none is sent: a colleague may have changed it since.
  const sendExceptions = !isEdit || enteredExceptions !== openedExceptions;
  useUnsavedForm(entered !== opened);
  const guard = useDiscardGuard({ dirty: entered !== opened, busy: saving, onClose: () => onClose() });

  // Targets that are shown but not chosen here.
  const targetLabel = targetOrgId ? null
    : isEdit && policy ? targetSummary(policy, t)
      : ownerScope === "partner" ? t("peripheralPolicyForm.targets.everyOrganization") : null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    // An exception without any of the three matches nothing: said here, not dropped on the way.
    const blank = !sendExceptions ? -1 : exceptions.findIndex((ex) => !ex.vendor.trim() && !ex.product.trim() && !ex.serialNumber.trim());
    if (blank !== -1) {
      setError(t("peripheralPolicyForm.exceptionBlank", { number: blank + 1 }));
      return;
    }
    // Aimed at nothing, the policy would be saved and apply to no device.
    if ((!isEdit || targetsChanged) && targets.type !== "organization" && targets[targets.type].length === 0) {
      setError(t("peripheralPolicyForm.targetMissing"));
      return;
    }
    setSaving(true);
    setError(undefined);

    const body: Record<string, unknown> = {
      name,
      deviceClass,
      action,
      isActive,
      ...(sendExceptions ? { exceptions: exceptions.map((ex) => ({
        ...(ex.vendor.trim() ? { vendor: ex.vendor } : {}),
        ...(ex.product.trim() ? { product: ex.product } : {}),
        ...(ex.serialNumber.trim() ? { serialNumber: ex.serialNumber } : {}),
        allow: ex.allow,
        ...(ex.reason ? { reason: ex.reason } : {}),
        ...(ex.expiresAt ? { expiresAt: ex.expiresAt } : {}),
      })) } : {}),
    };

    if (isEdit) {
      body.id = policy!.id;
    }
    // Unchanged targets are left out: the API keeps the stored ones (#9620).
    if (!isEdit || targetsChanged) Object.assign(body, targetBody(targets));
    if (!isEdit && isPartnerScope) {
      // Create-only: updates never move a policy between ownership axes.
      body.ownerScope = ownerScope;
    }

    // An org-owned create carries its org in the body (#8338); partner-wide carries none.
    if (!isEdit && ownerScope === "organization") {
      if (fleet.needsOrgSelection) {
        setSaving(false);
        setError(t("common:layout.orgRequired.title"));
        return;
      }
      body.orgId = fleet.bodyOrgId;
    }

    try {
      surfaceSyncWarning(await runAction({
        request: () =>
          fetchWithAuth("/peripherals/policies", {
            method: "POST",
            body: JSON.stringify(body),
          }),
        errorFallback: t("peripheralPolicyForm.errors.save"),
        successMessage: isEdit
          ? t("peripheralPolicyForm.saved.updated")
          : t("peripheralPolicyForm.saved.created"),
      }));
      onClose(true);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      setError(
        err instanceof Error
          ? err.message
          : t("peripheralPolicyForm.errors.generic"),
      );
    } finally {
      setSaving(false);
    }
  };

  const addException = () =>
    setExceptions((prev) => [...prev, emptyException()]);

  const removeException = (idx: number) =>
    setExceptions((prev) => prev.filter((_, i) => i !== idx));

  const updateException = (
    idx: number,
    field: keyof ExceptionRule,
    value: string | boolean,
  ) =>
    setExceptions((prev) =>
      prev.map((ex, i) => (i === idx ? { ...ex, [field]: value } : ex)),
    );

  return (
    <>
      <Drawer
        open
        onClose={guard.requestClose}
        title={isEdit ? t("peripheralPolicyForm.editTitle") : t("peripheralPolicyForm.createTitle")}
        width="max-w-2xl"
        dataTestId="peripheral-policy-form"
        closeDisabled={saving}
        yieldEscapeToModalsAbove
      >
        <form onSubmit={handleSubmit} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
              {error}
            </div>
          )}

          {/* Ownership scope — partner-scope creators only, create-only (#2131) */}
          {!isEdit && isPartnerScope && (
            <fieldset
              className="space-y-2 rounded-md border p-4"
              data-testid="peripheral-policy-owner"
            >
              <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                {t("peripheralPolicyForm.scope")}
              </legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  checked={ownerScope === "partner"}
                  onChange={() => setOwnerScope("partner")}
                  data-testid="peripheral-policy-owner-partner"
                />
                {t("peripheralPolicyForm.allOrganizations")}{" "}
                <span className="text-muted-foreground">
                  {t("peripheralPolicyForm.partnerWide")}
                </span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  checked={ownerScope === "organization"}
                  onChange={() => setOwnerScope("organization")}
                  data-testid="peripheral-policy-owner-org"
                />
                {t("peripheralPolicyForm.thisOrganization")}
              </label>
            </fieldset>
          )}

          {/* All-organizations view: an org-owned policy needs an owner (#8338). */}
          {!isEdit && ownerScope === "organization" && fleet.isFleetScope && (
            <div>
              <label className="text-sm font-medium" htmlFor="peripheral-policy-org">
                {t("common:labels.organization")}
              </label>
              <select
                id="peripheral-policy-org"
                value={fleet.orgId}
                onChange={(e) => fleet.setOrgId(e.target.value)}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                data-testid="peripheral-policy-org-picker"
              >
                <option value="" disabled>
                  {t("common:layout.org.noSelection")}
                </option>
                {fleet.organizations.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="text-sm font-medium" htmlFor="peripheral-policy-name">
              {t("common:labels.name")}
            </label>
            <input
              id="peripheral-policy-name"
              data-testid="peripheral-policy-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={200}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </div>

          {targetOrgId && (
            <PeripheralPolicyTargets
              key={targetOrgId}
              orgId={targetOrgId}
              orgName={organizations.find((org) => org.id === targetOrgId)?.name ?? null}
              targets={targets}
              onChange={(next) => setAimed({ orgId: targetOrgId, targets: next })}
              disabled={saving}
            />
          )}
          {targetLabel && (
            <div data-testid="peripheral-policy-target-section">
              <span className="text-sm font-medium">
                {t("peripheralPolicyForm.appliesTo")}
              </span>
              <p
                className="mt-1 rounded-md border bg-muted/30 px-3 py-2 text-sm"
                data-testid="peripheral-policy-target"
              >
                {targetLabel}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("peripheralPolicyForm.targetReadOnlyHint")}
              </p>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="text-sm font-medium" htmlFor="peripheral-policy-device-class">
                {t("peripheralPolicyForm.deviceClass")}
              </label>
              <select
                id="peripheral-policy-device-class"
                data-testid="peripheral-policy-device-class"
                value={deviceClass}
                onChange={(e) => setDeviceClass(e.target.value)}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="storage">
                  {t("peripheralPolicyForm.classes.storage")}
                </option>
                <option value="all_usb">
                  {t("peripheralPolicyForm.classes.all_usb")}
                </option>
                <option value="bluetooth">
                  {t("peripheralPolicyForm.classes.bluetooth")}
                </option>
                <option value="thunderbolt">
                  {t("peripheralPolicyForm.classes.thunderbolt")}
                </option>
              </select>
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor="peripheral-policy-action">
                {t("peripheralPolicyForm.action")}
              </label>
              <select
                id="peripheral-policy-action"
                data-testid="peripheral-policy-action"
                value={action}
                onChange={(e) => setAction(e.target.value)}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="allow">
                  {t("peripheralPolicyForm.actions.allow")}
                </option>
                <option value="block">
                  {t("peripheralPolicyForm.actions.block")}
                </option>
                <option value="read_only">
                  {t("peripheralPolicyForm.actions.read_only")}
                </option>
                <option value="alert">
                  {t("peripheralPolicyForm.actions.alert")}
                </option>
              </select>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <label className="text-sm font-medium" htmlFor="peripheral-policy-active">
              {t("common:states.active")}
            </label>
            <button
              id="peripheral-policy-active"
              data-testid="peripheral-policy-active"
              type="button"
              role="switch"
              aria-checked={isActive}
              onClick={() => setIsActive(!isActive)}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition ${isActive ? "bg-primary" : "bg-muted"}`}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white transition ${isActive ? "translate-x-6" : "translate-x-1"}`}
              />
            </button>
          </div>

          {/* Exceptions */}
          <div>
            <div className="flex items-center justify-between">
              <label className="text-sm font-medium">
                {t("peripheralPolicyForm.exceptions")}
              </label>
              <button
                type="button"
                onClick={addException}
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              >
                <Plus className="h-3 w-3" />{" "}
                {t("peripheralPolicyForm.addException")}
              </button>
            </div>
            {exceptions.length === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("peripheralPolicyForm.noExceptions")}
              </p>
            )}
            {allow && (
              <p role="status" className="mt-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
                {eventNote().join(" ")}
              </p>
            )}
            {allowNote && (
              <p className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">{allowNote}</p>
            )}
            <div className="mt-2 space-y-3">
              {exceptions.map((ex, idx) => (
                <div
                  key={idx}
                  className="rounded-md border bg-muted/10 p-3 space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("peripheralPolicyForm.exceptionNumber", {
                        number: idx + 1,
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeException(idx)}
                      aria-label={t("peripheralPolicyForm.removeException", { number: idx + 1 })}
                      className="rounded-md p-1 text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    {(
                      [
                        ["vendor", t("peripheralPolicyForm.vendor")],
                        ["product", t("peripheralPolicyForm.product")],
                        ["serialNumber", t("peripheralPolicyForm.serialNumber")],
                      ] as const
                    ).map(([field, label]) => (
                      <div key={field}>
                        <label
                          htmlFor={`peripheral-policy-exception-${field}-${idx}`}
                          className="sr-only"
                        >
                          {label}
                        </label>
                        <input
                          id={`peripheral-policy-exception-${field}-${idx}`}
                          data-testid={`peripheral-policy-exception-${field}-${idx}`}
                          value={ex[field]}
                          onChange={(e) =>
                            updateException(idx, field, e.target.value)
                          }
                          placeholder={label}
                          className="h-8 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                      </div>
                    ))}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="flex items-center gap-2">
                      <label
                        htmlFor={`peripheral-policy-exception-allow-${idx}`}
                        className="text-xs text-muted-foreground"
                      >
                        {t("peripheralPolicyForm.allow")}
                      </label>
                      <input
                        id={`peripheral-policy-exception-allow-${idx}`}
                        data-testid={`peripheral-policy-exception-allow-${idx}`}
                        type="checkbox"
                        checked={ex.allow}
                        onChange={(e) =>
                          updateException(idx, "allow", e.target.checked)
                        }
                        className="rounded border"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={`peripheral-policy-exception-reason-${idx}`}
                        className="sr-only"
                      >
                        {t("peripheralPolicyForm.reason")}
                      </label>
                      <input
                        id={`peripheral-policy-exception-reason-${idx}`}
                        data-testid={`peripheral-policy-exception-reason-${idx}`}
                        value={ex.reason}
                        onChange={(e) =>
                          updateException(idx, "reason", e.target.value)
                        }
                        placeholder={t("peripheralPolicyForm.reason")}
                        className="h-8 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor={`peripheral-policy-exception-expires-${idx}`}
                        className="sr-only"
                      >
                        {t("peripheralPolicyForm.expiresAt")}
                      </label>
                      {/* datetime-local reads/writes the browser's LOCAL time;
                          the stored value is a UTC ISO instant (#9621). */}
                      <input
                        id={`peripheral-policy-exception-expires-${idx}`}
                        data-testid={`peripheral-policy-exception-expires-${idx}`}
                        title={t("peripheralPolicyForm.expiresAt")}
                        type="datetime-local"
                        value={isoToLocalInput(ex.expiresAt)}
                        onChange={(e) =>
                          updateException(
                            idx,
                            "expiresAt",
                            localInputToIso(e.target.value),
                          )
                        }
                        className="h-8 w-full rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-3 border-t pt-4">
            <button
              type="button"
              onClick={guard.requestClose}
              className="h-10 rounded-md border px-4 text-sm font-medium hover:bg-muted"
            >
              {t("common:actions.cancel")}
            </button>
            <button
              type="submit"
              disabled={
                saving ||
                !name.trim() ||
                (!isEdit && ownerScope === "organization" && fleet.needsOrgSelection)
              }
              className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saving
                ? t("common:states.saving")
                : isEdit
                  ? t("peripheralPolicyForm.updatePolicy")
                  : t("peripheralPolicyForm.createPolicy")}
            </button>
          </div>
        </form>
      </Drawer>
      {guard.discardDialog}
    </>
  );
}
