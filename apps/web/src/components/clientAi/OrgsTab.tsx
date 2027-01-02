import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Building2,
  CheckCircle2,
  ClipboardCopy,
  Clock,
  ExternalLink,
  Loader2,
  Unplug,
  type LucideIcon,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { useWholeList } from "@/hooks/useWholeList";
import { OrgName } from "../scripts/ScriptScope";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { CHIP_TONE } from "../shared/chipTones";
import { FilterBar } from "../shared/filter";
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from "../shared/list";
import SiteLimitNotice from "../shared/SiteLimitNotice";
import { EmptyState, MissingValue, readBody } from "../shared/states";
import { loadErrorFromStatus } from "../shared/states/loadError";
import { showToast } from "../shared/Toast";
import { Dialog } from "../shared/Dialog";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { runAction, handleActionError } from "@/lib/runAction";
import { reportActionError } from "@/lib/reportActionError";
import { isUnknownOutcome, requireApiAnswer } from "@/lib/unknownOutcome";
import { usePermissions } from "@/lib/permissions";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { navigateTo } from "@/lib/navigation";
import { formatCurrency, formatNumber } from "@/lib/i18n/format";
import { Trans, useTranslation } from "react-i18next";
import AddinManifestFiles from "./AddinManifestFiles";
import "@/lib/i18n";

/**
 * AI for Office — per-org provisioning status + onboarding wizard (spec §9.1).
 * Reads GET /client-ai/admin/orgs (Plan-4 Task 2); the wizard writes Plan 1's
 * tenant-mapping and policy endpoints. Status chip is driven by consentStatus
 * exactly as Task 2 derives it: unknown → Not provisioned, pending → Consent
 * pending, granted → Active, or "Consent granted, AI off" while policyEnabled is
 * false: consent and the enable flip are independent facts.
 */

/** Row shape of GET /client-ai/admin/orgs (Plan-4 Task 2). */
export interface OrgStatusRow {
  orgId: string;
  orgName: string;
  mapped: boolean;
  entraTenantId: string | null;
  suggestedEntraTenantId: string | null;
  consentStatus: "unknown" | "pending" | "granted";
  policyEnabled: boolean;
  currentMonthCostCents: number;
  currentMonthMessages: number;
}

interface OrgsTabProps {
  /** Jump to the per-org policy editor (#policy/<orgId>, wired by AiForOfficePage). */
  onOpenPolicy: (orgId: string) => void;
}

// Mirrors ENTRA_TENANT_GUID_REGEX (apps/api routes/clientAi/schemas.ts) — UX
// pre-validation only; the server re-validates.
const ENTRA_TENANT_GUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const formatCost = (cents: number) => formatCurrency(cents / 100);

/** Spec §9.1 status: not provisioned / consent pending / active. "Active" needs both the consent and AI on. */
type OrgStatus = "active" | "consentedOff" | "consentPending" | "notProvisioned";
const statusOf = (row: OrgStatusRow): OrgStatus => {
  if (row.consentStatus === "granted") return row.policyEnabled ? "active" : "consentedOff";
  return row.consentStatus === "pending" ? "consentPending" : "notProvisioned";
};
const STATUS_CHIP: Record<OrgStatus, { tone: string; icon: LucideIcon; testId: string }> = {
  active: { tone: CHIP_TONE.success, icon: CheckCircle2, testId: "ai-office-status-active" },
  consentedOff: { tone: CHIP_TONE.neutral, icon: CheckCircle2, testId: "ai-office-status-consented" },
  consentPending: { tone: CHIP_TONE.warning, icon: Clock, testId: "ai-office-status-pending" },
  notProvisioned: { tone: CHIP_TONE.neutral, icon: Unplug, testId: "ai-office-status-unprovisioned" },
};

/** The 404 of the admin group's gate while AI for Office is off for the partner; the other one is the server's setting. */
export const PARTNER_OFF = "client_ai_partner_not_enabled";
/** A 404 that says AI for Office is off on this server. One of another kind is a failure: an older server does not know the address. */
export const isServerOff = (body: { code?: unknown; error?: unknown } | null) =>
  body?.code === "client_ai_not_configured"
  // What a server says that sends no code yet.
  || (body?.code === undefined && body?.error === "Breeze AI for Office is not enabled");

/** Says which switch is off, the partner's or the server's, and who turns it on. */
export function NotEnabledNotice({ partnerOff }: { partnerOff: boolean }) {
  const { t } = useTranslation("ai");
  return (
    <div
      className="rounded-lg border bg-card p-6 text-sm text-muted-foreground"
      data-testid="ai-office-not-enabled"
    >
      <p className="font-medium text-foreground">
        {partnerOff ? t("orgsTab.notEnabledForPartner.title") : t("orgsTab.notEnabled.title")}
      </p>
      <p className="mt-1">
        {partnerOff ? t("orgsTab.notEnabledForPartner.description") : (
          <Trans
            i18nKey="orgsTab.notEnabled.description"
            ns="ai"
            components={{ code: <code className="rounded bg-muted px-1" /> }}
          />
        )}
      </p>
    </div>
  );
}

const COLUMNS = ["organization", "status", "aiEnabled", "entraTenant", "cost", "messages"];

export default function OrgsTab({ onOpenPolicy }: OrgsTabProps) {
  const { t } = useTranslation("ai");
  const [wizardOrgId, setWizardOrgId] = useState<string | null>(null);
  const [unmapOrg, setUnmapOrg] = useState<OrgStatusRow | null>(null);
  const [unmapping, setUnmapping] = useState(false);
  const permitted = usePermissions().can("organizations", "write");
  const siteLimited = useSiteLimit() === "limited" && permitted;
  const canWrite = permitted && !siteLimited;
  useCloseWhenSiteLimited(siteLimited, unmapOrg !== null, () => setUnmapOrg(null));

  const list = useWholeList<OrgStatusRow>("/client-ai/admin/orgs", async () => {
    const res = await fetchWithAuth("/client-ai/admin/orgs");
    if (res.status === 401) void navigateTo("/login", { replace: true });
    if (res.status === 404) {
      const body: unknown = await res.json().catch(() => null);
      // What is off travels with the error, so a late answer for another organization cannot leave it behind.
      const answer = body as { code?: unknown; error?: unknown } | null;
      throw { ...loadErrorFromStatus(404, body), off: answer?.code === PARTNER_OFF ? "partnerOff" : isServerOff(answer) ? "serverOff" : undefined };
    }
    return (await readBody<{ data?: OrgStatusRow[] }>(res)).data ?? [];
  });
  const { rows } = list.source;

  const unmap = async (org: OrgStatusRow): Promise<boolean> => {
    setUnmapping(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(
            `/client-ai/admin/orgs/${org.orgId}/tenant-mapping`,
            {
              method: "DELETE",
            },
          ),
        errorFallback: t("orgsTab.errors.removeMapping"),
        successMessage: t("orgsTab.messages.mappingRemoved", {
          orgName: org.orgName,
        }),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      });
      setUnmapOrg(null);
      return true;
    } catch (err) {
      // Without an answer the list says whether the mapping is gone.
      if (!reportActionError(err, t("orgsTab.errors.removeMapping"))) return false;
      setUnmapOrg(null);
      return true;
    } finally {
      setUnmapping(false);
    }
  };

  const columns = useMemo<ListColumn<OrgStatusRow>[]>(() => {
    const statusLabel = (row: OrgStatusRow) => t(/* i18n-dynamic */ `orgsTab.status.${statusOf(row)}`);
    const enabledLabel = (row: OrgStatusRow) => (row.policyEnabled ? t("common:labels.yes") : t("common:labels.no"));
    return [
      {
        id: "organization", label: t("common:labels.organization"), locked: true, card: "title",
        sortKey: "organization", exportValue: (row) => row.orgName,
        // A long name leaves the other columns their room, as in the list of organizations.
        cell: (row) => <span className="block break-words font-medium sm:max-w-36 xl:max-w-56 2xl:max-w-xs"><OrgName orgId={row.orgId} name={row.orgName} /></span>,
      },
      {
        id: "status", label: t("common:labels.status"), card: "subtitle", sortKey: "status", exportValue: statusLabel,
        cell: (row) => {
          const { tone, icon: Icon, testId } = STATUS_CHIP[statusOf(row)];
          return (
            <span data-testid={testId} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${tone}`}>
              <Icon className="h-3 w-3" aria-hidden="true" /> {statusLabel(row)}
            </span>
          );
        },
      },
      {
        id: "aiEnabled", label: t("orgsTab.columns.aiEnabled"), sortKey: "aiEnabled", exportValue: enabledLabel,
        cell: (row) => <span className={row.policyEnabled ? undefined : "text-muted-foreground"}>{enabledLabel(row)}</span>,
      },
      {
        id: "entraTenant", label: t("orgsTab.columns.entraTenant"), sortKey: "entraTenant", exportValue: (row) => row.entraTenantId,
        cell: (row) => (row.entraTenantId
          ? <span className="block min-w-40 break-all font-mono text-xs text-muted-foreground">{row.entraTenantId}</span>
          : <MissingValue reason="notApplicable" />),
      },
      {
        id: "cost", label: t("orgsTab.columns.costMtd"), align: "right", sortKey: "cost", exportValue: (row) => row.currentMonthCostCents,
        cell: (row) => formatCost(row.currentMonthCostCents),
      },
      {
        id: "messages", label: t("orgsTab.columns.messagesMtd"), align: "right", sortKey: "messages", exportValue: (row) => row.currentMonthMessages,
        cell: (row) => formatNumber(row.currentMonthMessages),
      },
    ];
  }, [t]);

  const action = (
    id: string,
    label: string,
    act: (row: OrgStatusRow) => unknown,
  ): ObjectAction<OrgStatusRow, never> => ({
    id,
    label,
    surfaces: ["row"],
    appliesTo: (row) => (list.isBusy(row.orgId) ? { reason: t("common:states.loading") } : true),
    run: async (targets) => {
      const row = targets.mode === "ids" ? rows.find((one) => one.orgId === targets.ids[0]) : undefined;
      if (row) await act(row);
    },
  });
  // The mapping and the enabling ask for organizations:write. Who may only read
  // opens a mapped one for its consent link and the deployment steps.
  const actions: ObjectAction<OrgStatusRow, never>[] = [
    {
      ...action("wizard", t("orgsTab.setUp"), (row) => setWizardOrgId(row.orgId)),
      rowLabel: (row) => (row.mapped ? t("orgsTab.manage") : t("orgsTab.setUp")),
      visibleFor: (row) => canWrite || row.mapped,
      primary: true,
    },
    action("policy", canWrite ? t("orgsTab.editPolicy") : t("orgsTab.viewPolicy"), (row) => onOpenPolicy(row.orgId)),
    {
      ...action("unmap", t("orgsTab.unmap"), setUnmapOrg),
      permission: "organizations:write",
      visibleFor: (row) => canWrite && row.mapped,
      confirm: "destructive",
    },
  ];
  const matches = useCallback((row: OrgStatusRow, { search }: ListQueryState) => {
    const needle = search.trim().toLowerCase();
    return [row.orgName, row.entraTenantId ?? ""].some((text) => text.toLowerCase().includes(needle));
  }, []);

  // The whole /client-ai/admin group 404s until the add-in app registration is
  // configured on the API (CLIENT_AI_ENTRA_CLIENT_ID), and while AI for Office is
  // off for the partner. An older API sends no code: then it is said as before.
  const off = (list.source.error as { off?: "partnerOff" | "serverOff" } | null)?.off;
  if (off) return <NotEnabledNotice partnerOff={off === "partnerOff"} />;

  const wizardRow = wizardOrgId
    ? (rows.find((r) => r.orgId === wizardOrgId) ?? null)
    : null;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{t("orgsTab.title")}</h2>
        <p className="text-sm text-muted-foreground">{t("orgsTab.description")}</p>
      </div>
      {siteLimited && <SiteLimitNotice about="aiForOffice" />}
      <ObjectList<OrgStatusRow, never>
        listId="ai-office-orgs"
        hashPrefix="orgs"
        label={t("orgsTab.title")}
        object={t("orgsTab.object")}
        columns={columns}
        defaultColumns={COLUMNS}
        source={{ ...list.source, matches }}
        sortAllowed={(key) => COLUMNS.includes(key)}
        getRowId={(row) => row.orgId}
        getRowLabel={(row) => row.orgName}
        rowSelection={false}
        actions={actions}
        toolbar={(bar) => (
          <FilterBar state={bar} fields={[]} search={{ scope: t("orgsTab.search"), wait: false }} testId="ai-office-orgs-filter" />
        )}
        states={{
          empty: (
            <EmptyState
              icon={<Building2 className="h-7 w-7" aria-hidden="true" />}
              title={t("orgsTab.noOrganizations")}
              testId="ai-office-orgs-empty"
            />
          ),
        }}
        testId="ai-office-orgs"
      />

      {wizardRow && (
        <OnboardingWizard
          // Its steps start again when the limit to sites becomes known.
          key={canWrite ? "change" : "view"}
          row={wizardRow}
          canWrite={canWrite}
          onClose={() => setWizardOrgId(null)}
          onChanged={list.read.reload}
          onOpenPolicy={onOpenPolicy}
        />
      )}

      <ConfirmDialog
        open={canWrite && unmapOrg !== null}
        onClose={() => setUnmapOrg(null)}
        onConfirm={() => { if (unmapOrg) void list.once(unmapOrg.orgId, () => unmap(unmapOrg)); }}
        title={t("orgsTab.removeMapping.title")}
        message={
          unmapOrg
            ? t("orgsTab.removeMapping.message", { orgName: unmapOrg.orgName })
            : ""
        }
        confirmLabel={t("orgsTab.removeMapping.confirm")}
        isLoading={unmapping}
        confirmTestId="ai-office-unmap-confirm"
      />
    </div>
  );
}

// ── Onboarding wizard (spec §9.1) ────────────────────────────────────────────

type WizardStep = 1 | 2 | 3 | 4;

function initialStep(row: OrgStatusRow, canWrite: boolean): WizardStep {
  if (!canWrite) return row.consentStatus === "granted" ? 4 : 2;
  if (!row.mapped) return 1;
  if (row.consentStatus === "pending") return 2;
  if (!row.policyEnabled) return 3;
  return 4;
}

interface ConsentInfo {
  url: string;
  tenantSegment: string;
  redirectUri: string;
}

function OnboardingWizard({
  row,
  canWrite,
  onClose,
  onChanged,
  onOpenPolicy,
}: {
  row: OrgStatusRow;
  /** False: only the steps that read, the consent link and the deployment. */
  canWrite: boolean;
  onClose: () => void;
  onChanged: () => void;
  onOpenPolicy: (orgId: string) => void;
}) {
  const { t } = useTranslation("ai");
  const [step, setStep] = useState<WizardStep>(() => initialStep(row, canWrite));
  const [tenantId, setTenantId] = useState(
    row.entraTenantId ?? row.suggestedEntraTenantId ?? "",
  );
  const [saving, setSaving] = useState(false);
  const [consent, setConsent] = useState<ConsentInfo | null>(null);
  const [consentError, setConsentError] = useState(false);

  // Step 2 needs the admin-consent URL (GET /client-ai/admin/orgs/:orgId/consent-url, Task 2).
  useEffect(() => {
    if (step !== 2) return;
    let cancelled = false;
    setConsent(null);
    setConsentError(false);
    fetchWithAuth(`/client-ai/admin/orgs/${row.orgId}/consent-url`)
      .then((r) =>
        r.ok
          ? (r.json() as Promise<ConsentInfo>)
          : Promise.reject(new Error(`HTTP ${r.status}`)),
      )
      .then((data) => {
        if (!cancelled) setConsent(data);
      })
      .catch(() => {
        if (!cancelled) setConsentError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [step, row.orgId]);

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: step === 1 && tenantId.trim() !== (row.entraTenantId ?? row.suggestedEntraTenantId ?? ""),
    busy: saving,
    onClose,
  });
  const tenantIdValid = ENTRA_TENANT_GUID_REGEX.test(tenantId.trim());

  const saveMapping = async () => {
    if (!tenantIdValid || saving) return;
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/client-ai/admin/orgs/${row.orgId}/tenant-mapping`, {
            method: "PUT",
            body: JSON.stringify({ entraTenantId: tenantId.trim() }),
          }),
        errorFallback: t("orgsTab.errors.saveMapping"),
        successMessage: t("orgsTab.messages.mappingSaved"),
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      });
      onChanged();
      setStep(2);
    } catch (err) {
      // 409 tenant_already_mapped surfaces via runAction's error toast (the
      // API's deliberately opaque message — it never reveals the owning org).
      handleActionError(err, t("orgsTab.errors.saveMapping"));
    } finally {
      setSaving(false);
    }
  };

  const copyConsentUrl = async () => {
    if (!consent) return;
    try {
      await navigator.clipboard.writeText(consent.url);
      showToast({
        type: "success",
        message: t("orgsTab.messages.consentCopied"),
      });
    } catch {
      showToast({ type: "error", message: t("orgsTab.errors.copyConsent") });
    }
  };

  const enablePolicy = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/client-ai/admin/orgs/${row.orgId}/policy`, {
            method: "PUT",
            body: JSON.stringify({ enabled: true }),
          }),
        errorFallback: t("orgsTab.errors.enableAi"),
        successMessage: t("orgsTab.messages.aiEnabled", {
          orgName: row.orgName,
        }),
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      });
      onChanged();
      setStep(4);
    } catch (err) {
      handleActionError(err, t("orgsTab.errors.enableAi"));
    } finally {
      setSaving(false);
    }
  };

  const steps = ([
    { n: 1, label: t("orgsTab.wizard.steps.tenant"), writes: true },
    { n: 2, label: t("orgsTab.wizard.steps.consent"), writes: false },
    { n: 3, label: t("orgsTab.wizard.steps.enable"), writes: true },
    { n: 4, label: t("orgsTab.wizard.steps.deploy"), writes: false },
  ] as const).filter((s) => canWrite || !s.writes);

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t("orgsTab.wizard.title", { orgName: row.orgName })}
      maxWidth="2xl"
      className="max-h-[90vh] overflow-y-auto p-6"
    >
      <h2 className="text-lg font-semibold">
        {t("orgsTab.wizard.title", { orgName: row.orgName })}
      </h2>
      <div
        className="mt-3 flex flex-wrap items-center gap-2"
        data-testid="ai-office-wizard-steps"
      >
        {steps.map((s, i) => (
          <div key={s.n} className="flex items-center gap-2">
            {i > 0 && <div className="h-px w-6 bg-border" />}
            <span
              className={`inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs font-medium ${
                step === s.n
                  ? "bg-primary text-primary-foreground"
                  : step > s.n
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    : "bg-muted text-muted-foreground"
              }`}
            >
              {i + 1}. {s.label}
            </span>
          </div>
        ))}
      </div>

      {step === 1 && (
        <div className="mt-5 space-y-3" data-testid="ai-office-wizard-step-1">
          <p className="text-sm text-muted-foreground">
            {t("orgsTab.wizard.mapDescription")}
            {row.suggestedEntraTenantId && !row.entraTenantId
              ? t("orgsTab.wizard.prefilled")
              : ""}
          </p>
          <label className="block text-sm">
            <span className="text-muted-foreground">
              {t("orgsTab.wizard.entraTenantId")}
            </span>
            <input
              type="text"
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              placeholder="00000000-0000-0000-0000-000000000000"
              className="mt-1 w-full rounded-md border bg-background px-3 py-2 font-mono text-sm"
              data-testid="ai-office-wizard-tenant-input"
            />
          </label>
          {tenantId.trim() !== "" && !tenantIdValid && (
            <p className="text-xs text-destructive">
              {t("orgsTab.wizard.guidError")}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            >
              {t("common:actions.cancel")}
            </button>
            <button
              type="button"
              onClick={() => void saveMapping()}
              disabled={!tenantIdValid || saving}
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
              data-testid="ai-office-wizard-save-mapping"
            >
              {saving
                ? t("common:states.saving")
                : t("orgsTab.wizard.saveContinue")}
            </button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="mt-5 space-y-3" data-testid="ai-office-wizard-step-2">
          <p className="text-sm text-muted-foreground">
            {t("orgsTab.wizard.consentDescription")}
          </p>
          {consentError && (
            <p className="text-sm text-destructive">
              {t("orgsTab.errors.loadConsent")}
            </p>
          )}
          {!consent && !consentError && (
            <p className="text-sm text-muted-foreground">
              <Loader2 className="inline h-4 w-4 animate-spin" />{" "}
              {t("orgsTab.wizard.loadingConsent")}
            </p>
          )}
          {consent && (
            <>
              <div className="flex items-center gap-2">
                <code
                  className="block flex-1 overflow-x-auto whitespace-nowrap rounded-md border bg-muted/40 px-3 py-2 text-xs"
                  data-testid="ai-office-consent-url"
                >
                  {consent.url}
                </code>
                <button
                  type="button"
                  onClick={() => void copyConsentUrl()}
                  className="inline-flex items-center gap-1 rounded-md border px-2 py-2 text-xs hover:bg-muted"
                  data-testid="ai-office-consent-copy"
                  title={t("orgsTab.wizard.copyUrl")}
                >
                  <ClipboardCopy className="h-4 w-4" />
                </button>
                <a
                  href={consent.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border px-2 py-2 text-xs hover:bg-muted"
                  title={t("orgsTab.wizard.openNewTab")}
                >
                  <ExternalLink className="h-4 w-4" />
                </a>
              </div>
              <p className="text-xs text-muted-foreground">
                {t("orgsTab.wizard.afterConsent")}
              </p>
            </>
          )}
          <div className="flex justify-between gap-2">
            <button
              type="button"
              onClick={canWrite ? () => setStep(1) : onClose}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            >
              {canWrite ? t("common:actions.back") : t("common:actions.close")}
            </button>
            <button
              type="button"
              onClick={() => setStep(canWrite ? 3 : 4)}
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground"
              data-testid="ai-office-wizard-consent-done"
            >
              {t("orgsTab.wizard.consentGranted")}
            </button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="mt-5 space-y-3" data-testid="ai-office-wizard-step-3">
          <p className="text-sm text-muted-foreground">
            <Trans
              i18nKey="orgsTab.wizard.enableDescription"
              ns="ai"
              components={{ code: <code /> }}
            />
          </p>
          <div className="flex justify-between gap-2">
            <button
              type="button"
              onClick={() => setStep(2)}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
            >
              {t("common:actions.back")}
            </button>
            <button
              type="button"
              onClick={() => void enablePolicy()}
              disabled={saving}
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
              data-testid="ai-office-wizard-enable"
            >
              {saving
                ? t("orgsTab.wizard.enabling")
                : row.policyEnabled
                  ? t("orgsTab.wizard.alreadyEnabled")
                  : t("orgsTab.wizard.enableAi")}
            </button>
          </div>
        </div>
      )}

      {step === 4 && (
        <div className="mt-5 space-y-3" data-testid="ai-office-wizard-step-4">
          <p className="text-sm font-medium">
            {t("orgsTab.wizard.deployTitle")}
          </p>
          <p className="text-sm text-muted-foreground">
            {t("orgsTab.wizard.deployIntro")}
          </p>
          <AddinManifestFiles />
          <ol className="list-decimal space-y-1.5 pl-5 text-sm text-muted-foreground">
            <li>
              <Trans
                i18nKey="orgsTab.wizard.deploySteps.signIn"
                ns="ai"
                components={{
                  strong: <span className="font-medium text-foreground" />,
                }}
              />
            </li>
            <li>
              <Trans
                i18nKey="orgsTab.wizard.deploySteps.upload"
                ns="ai"
                components={{
                  strong: <span className="font-medium text-foreground" />,
                }}
              />
            </li>
            <li>{t("orgsTab.wizard.deploySteps.assign")}</li>
            <li>{t("orgsTab.wizard.deploySteps.wait")}</li>
            <li>{t("orgsTab.wizard.deploySteps.signInAutomatically")}</li>
          </ol>
          <div className="flex justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                onOpenPolicy(row.orgId);
                onClose();
              }}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
              data-testid="ai-office-wizard-open-policy"
            >
              {t("orgsTab.wizard.openPolicyEditor")}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground"
              data-testid="ai-office-wizard-done"
            >
              {t("common:actions.done")}
            </button>
          </div>
        </div>
      )}
    </Dialog>
    {discardDialog}
    </>
  );
}
