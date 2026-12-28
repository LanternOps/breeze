import { useEffect, useRef, useState } from "react";
import { PERMISSION_GRANTS } from "@breeze/shared";
import { useTranslation } from "react-i18next";
import { extractApiError } from "@/lib/apiError";
import { usePermissions } from "@/lib/permissions";
import { ActionError, runAction } from "@/lib/runAction";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { Dialog } from "../shared/Dialog";
import { showToast } from "../shared/Toast";

type PamVerdict = "allowlist" | "blocklist" | "audit" | null;

type RolloutPreview = {
  enabled: boolean;
  previewToken: string | null;
  previewVersion: string;
  summary: {
    devicesEvaluated: number;
    devicesAffected: number;
    devicesWithNewPolicies: number;
    devicesWithPotentialPamOverlap: number;
    devicesWithPamVerdictChanges: number;
    devicesWithRemediationChanges: number;
  };
  devices: Array<{
    deviceId: string;
    name: string;
    currentPolicyName: string | null;
    additionalPolicyNames: string[];
    pamPotentialOverlap: boolean;
    pamVerdictChanges: Array<{ path: string; before: PamVerdict; after: PamVerdict }>;
    remediationChanges: Array<{ name: string; verb: "install" | "uninstall"; change: "added" | "removed" }>;
  }>;
  sampleLimit: number;
  nextOffset: number | null;
  detailLimitPerDevice: number;
  pamHistoryLimitPerDevice: number;
};

const rolloutGrants = [
  PERMISSION_GRANTS.ORGS_WRITE,
  PERMISSION_GRANTS.DEVICES_READ,
  PERMISSION_GRANTS.DEVICES_EXECUTE,
  PERMISSION_GRANTS.PAM_MANAGE_POLICY,
];
const stalePreviewCode = "STALE_ADDITIVE_SOFTWARE_POLICY_PREVIEW";
const buttonClass = "rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";

function RolloutImpact({ preview }: { preview: RolloutPreview }) {
  const { t } = useTranslation("policies");
  const { summary, devices, detailLimitPerDevice, pamHistoryLimitPerDevice } = preview;
  const verdictLabels = {
    allowlist: t("software.additiveRollout.verdictAllow"),
    blocklist: t("software.additiveRollout.verdictDeny"),
    audit: t("software.additiveRollout.verdictAudit"),
  };
  const labels = [
    [t("software.additiveRollout.devicesEvaluated"), summary.devicesEvaluated],
    [t("software.additiveRollout.devicesWithNewPolicies"), summary.devicesWithNewPolicies],
    [t("software.additiveRollout.devicesWithPotentialPamOverlap"), summary.devicesWithPotentialPamOverlap],
    [t("software.additiveRollout.devicesWithPamVerdictChanges"), summary.devicesWithPamVerdictChanges],
    [t("software.additiveRollout.devicesWithRemediationChanges"), summary.devicesWithRemediationChanges],
  ];

  return (
    <div className="space-y-4">
      <dl className="grid gap-2 sm:grid-cols-2">
        {labels.map(([label, count]) => (
          <div className="flex items-start justify-between gap-2 rounded-md border p-2" key={label}>
            <dt>{label}</dt>
            <dd className="font-semibold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      <p className="text-muted-foreground">
        {t("software.additiveRollout.previewScope", { detailLimitPerDevice, pamHistoryLimitPerDevice })}
      </p>
      {devices.length > 0 && (
        <ul className="max-h-80 space-y-2 overflow-auto">
          {devices.map((device) => (
            <li className="rounded-md border p-3" key={device.deviceId}>
              <p className="break-all font-medium">{device.name}</p>
              <p>{t("software.additiveRollout.currentPolicy", { name: device.currentPolicyName ?? t("software.additiveRollout.none") })}</p>
              {device.additionalPolicyNames.length > 0 && (
                <p>{t("software.additiveRollout.additionalPolicies", { names: device.additionalPolicyNames.join(", ") })}</p>
              )}
              {device.pamPotentialOverlap && <p>{t("software.additiveRollout.pamOverlap")}</p>}
              {device.pamVerdictChanges.map(({ path, before, after }) => (
                <p className="break-all" key={JSON.stringify([path, before, after])}>
                  {t("software.additiveRollout.pamChange", {
                    path,
                    before: before ? verdictLabels[before] : t("software.additiveRollout.verdictNone"),
                    after: after ? verdictLabels[after] : t("software.additiveRollout.verdictNone"),
                  })}
                </p>
              ))}
              {device.remediationChanges.map(({ name, verb, change }) => (
                <p key={JSON.stringify([name, verb, change])}>
                  {t("software.additiveRollout.remediationChange", {
                    name,
                    action: verb === "install" ? t("software.additiveRollout.install") : t("software.additiveRollout.uninstall"),
                    change: change === "added" ? t("software.additiveRollout.added") : t("software.additiveRollout.removed"),
                  })}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RolloutDialog({ orgId, orgName, onClose, onEnabled }: {
  orgId: string;
  orgName: string;
  onClose: () => void;
  onEnabled: () => void;
}) {
  const { t } = useTranslation("policies");
  const [preview, setPreview] = useState<RolloutPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState({ offset: 0, version: null as string | null });
  const [loadedOffset, setLoadedOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const enabling = useRef(false);
  const route = `/software-policies/additive-rollout/${orgId}`;
  const previewError = t("software.additiveRollout.previewError");
  const stalePreview = t("software.additiveRollout.stalePreview");

  useEffect(() => {
    const controller = new AbortController();
    async function loadPreview() {
      try {
        const query = page.offset ? `?offset=${page.offset}` : "";
        const response = await fetchWithAuth(`${route}/preview${query}`, { signal: controller.signal });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(extractApiError(data, previewError));
        if (!data || !data.summary || !Array.isArray(data.devices)
          || typeof data.enabled !== "boolean" || typeof data.previewVersion !== "string") {
          throw new Error(previewError);
        }
        if (controller.signal.aborted) return;
        if (!data.enabled && page.version !== null && page.version !== data.previewVersion) {
          setPreview(null);
          setError(stalePreview);
          return;
        }
        setPreview(data);
        setLoadedOffset(page.offset);
      } catch (err) {
        if (controller.signal.aborted) return;
        // A failed page must not leave the previous page's activation token usable.
        setPreview(null);
        setError(err instanceof Error ? err.message : previewError);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void loadPreview();
    return () => controller.abort();
  }, [route, previewError, stalePreview, page]);

  const loadPage = (offset: number, version: string | null) => {
    setError(null);
    setLoading(true);
    if (version === null) setPreview(null);
    setPage({ offset, version });
  };

  const enable = async () => {
    if (!preview?.previewToken || loading || enabling.current) return;
    enabling.current = true;
    setSubmitting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`${route}/enable`, {
          method: "POST",
          body: JSON.stringify({ previewToken: preview.previewToken }),
        }),
        errorFallback: t("software.additiveRollout.enableError"),
        successMessage: t("software.additiveRollout.enabled"),
        friendly: (code) => code === stalePreviewCode ? t("software.additiveRollout.stalePreview") : undefined,
      });
      onEnabled();
    } catch (err) {
      if (err instanceof ActionError) {
        if (err.code === stalePreviewCode) {
          setPreview(null);
          setError(t("software.additiveRollout.stalePreview"));
        }
      } else {
        showToast({ type: "error", message: t("software.additiveRollout.enableError") });
      }
    } finally {
      enabling.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onClose={() => { if (!enabling.current) onClose(); }}
      title={t("software.additiveRollout.title")}
      maxWidth="3xl"
      className="p-5"
    >
      <div className="space-y-4 text-sm">
        <h2 className="text-lg font-semibold">{t("software.additiveRollout.title")}</h2>
        <p>{t("software.additiveRollout.organization", { name: orgName })}</p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {loading && <p role="status">{t("software.additiveRollout.loading")}</p>}
        {preview?.enabled && <p role="status">{t("software.additiveRollout.enabled")}</p>}
        {preview && !preview.enabled && (
          <>
            <RolloutImpact preview={preview} />
            {(loadedOffset > 0 || preview.nextOffset !== null) && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p aria-live="polite">
                  {t("software.additiveRollout.showingDevices", {
                    first: loadedOffset + 1,
                    last: loadedOffset + preview.devices.length,
                    total: preview.summary.devicesAffected,
                  })}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={() => loadPage(Math.max(0, loadedOffset - preview.sampleLimit), preview.previewVersion)}
                    disabled={loadedOffset === 0 || submitting || loading}
                  >
                    {t("software.additiveRollout.previousPage")}
                  </button>
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={() => {
                      if (preview.nextOffset !== null) loadPage(preview.nextOffset, preview.previewVersion);
                    }}
                    disabled={preview.nextOffset === null || submitting || loading}
                  >
                    {t("software.additiveRollout.nextPage")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={buttonClass} onClick={onClose} disabled={submitting}>
            {t("software.additiveRollout.close")}
          </button>
          {error && <button type="button" className={buttonClass} onClick={() => loadPage(0, null)}>{t("software.additiveRollout.reload")}</button>}
          {preview && !preview.enabled && (
            <button
              type="button"
              className="rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              onClick={() => void enable()}
              disabled={submitting || loading || !preview.previewToken}
            >
              {submitting ? t("software.additiveRollout.enabling") : t("software.additiveRollout.enable")}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function OrganizationRollout({ orgId, orgName, onEnabled }: {
  orgId: string;
  orgName: string;
  onEnabled: () => void;
}) {
  const { t } = useTranslation("policies");
  const [open, setOpen] = useState(false);

  return (
    <div className="flex justify-end">
      <button type="button" className={buttonClass} onClick={() => setOpen(true)}>
        {t("software.additiveRollout.reviewImpact")}
      </button>
      {open && <RolloutDialog
        orgId={orgId}
        orgName={orgName}
        onClose={() => setOpen(false)}
        onEnabled={() => {
          setOpen(false);
          onEnabled();
        }}
      />}
    </div>
  );
}

export default function AdditiveSoftwarePolicyRollout({ onEnabled }: { onEnabled: () => void }) {
  const { can } = usePermissions();
  const org = useOrgStore((state) => state.organizations.find(({ id }) => id === state.currentOrgId));

  if (!org || !rolloutGrants.every(({ resource, action }) => can(resource, action))) return null;
  return <OrganizationRollout key={org.id} orgId={org.id} orgName={org.name} onEnabled={onEnabled} />;
}
