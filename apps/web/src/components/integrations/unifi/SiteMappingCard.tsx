// Site mapping — cloud (UniFi host/site → Breeze site) and self-hosted
// (agent-discovered controller site → Breeze site) variants. These were two
// near-duplicate blocks in UnifiIntegration.tsx sharing the "Site mapping"
// heading; kept as one component with a `variant` discriminant rather than
// merged, so each JSX branch stays a verbatim move (#2382, no behavior change).

import { useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { AlertTriangle, Loader2, Plug, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { scrollWithinNearest } from "@/lib/scrollWithin";
import { ErrorState } from "../../shared/states/ErrorState";
import { StateRegion } from "../../shared/states/StateRegion";
import RestrictedKeyNotice from "./RestrictedKeyNotice";
import { SuggestionChip } from "@/components/integrations/matching/SuggestionChip";
import { SuggestedMatchReviewModal } from "@/components/integrations/matching/SuggestedMatchReviewModal";
import { buildSuggestionReviewLists } from "@/components/integrations/matching/orgSuggestions";
import { mapKey } from "./unifiTypes";
import type {
  ControllerSite,
  HostKeyOutcome,
  SiteGroup,
  UnifiHostOption,
  UnifiSiteSuggestion,
} from "./unifiTypes";

interface SavedMappingsRead {
  // Whether the stored mappings were read. Without them every picker would say
  // "Not mapped", so there is no picker and no Save.
  mappingsState: "loading" | "ready" | "error";
  onRetryMappings: () => void;
}

type SiteMappingCardProps = SavedMappingsRead & (
  | {
      variant: "cloud";
      hosts: UnifiHostOption[] | null;
      hostsLoading: boolean;
      hostsError: string | null;
      // Labels of the keys UniFi rejected (every key failed to authenticate).
      hostsRejectedKeys?: string[];
      // False when a key failed during the live read (#11808).
      hostsComplete?: boolean;
      hostKeys?: HostKeyOutcome[];
      // Name-match suggestions for the unmapped live sites (same vein as the
      // Pax8 company chips), keyed by mapKey(host, site).
      siteSuggestions?: ReadonlyMap<string, UnifiSiteSuggestion>;
      onAcceptSuggestion?: (key: string, orgId: string) => void;
      // Bulk confirm from the review modal: every checked site's key, resolved
      // to its suggested org by the caller.
      onAcceptSuggestions?: (keys: string[]) => void;
      // {unmapped, suggested} counts from the API's hosts response; null when
      // the API is older or the read failed, so the summary line hides.
      hostsSummary?: { unmapped: number; suggested: number } | null;
      selection: Record<string, string>;
      setSelection: Dispatch<SetStateAction<Record<string, string>>>;
      sitesByOrg: SiteGroup[];
      savingMappings: boolean;
      onRefresh: () => void;
      onSave: () => void;
    }
  | {
      variant: "self_hosted";
      controllerSites: ControllerSite[] | null;
      selection: Record<string, string>;
      setSelection: Dispatch<SetStateAction<Record<string, string>>>;
      sitesByOrg: SiteGroup[];
      savingControllerMappings: boolean;
      onRefresh: () => void;
      onSave: () => void;
    }
);

export default function SiteMappingCard(props: SiteMappingCardProps) {
  const { t } = useTranslation("integrations");
  const { selection, setSelection, sitesByOrg, onRefresh, onSave, mappingsState, onRetryMappings } = props;
  // What stands in for the table while the stored mappings are not read, or null.
  const unread = (testId: string) =>
    mappingsState === "error" ? (
      <ErrorState
        size="sm"
        title={t("unifiIntegration.mappingsLoadFailed")}
        onRetry={onRetryMappings}
        testId={testId}
      />
    ) : mappingsState === "loading" ? (
      <p className="py-6 text-sm text-muted-foreground" data-state-loading="">
        {t("common:states.loading")}
      </p>
    ) : null;

  // Review-modal state (cloud variant only): every unmapped site carrying a
  // plain `match` suggestion is reviewable; ambiguous and contested rows are
  // listed as blocked, because a person resolves those in the table.
  const [reviewOpen, setReviewOpen] = useState(false);
  const reviewLists = useMemo(() => {
    const cloud = props.variant === "cloud" ? props : null;
    if (!cloud || !cloud.hosts) return { items: [], blocked: [] };
    const rows = cloud.hosts.flatMap((h) =>
      h.sites.map((s) => ({ key: mapKey(h.id, s.id), name: s.name, hostName: h.name })),
    );
    return buildSuggestionReviewLists(rows, (r) => {
      const suggestion = cloud.siteSuggestions?.get(r.key) ?? null;
      // When the host name produced the match, show it instead of the generic
      // site name ("Default") — the host name is the meaningful signal.
      const externalName = suggestion?.matchedOn === "host" && r.hostName ? r.hostName : r.name;
      return { key: r.key, externalName, suggestion };
    });
  }, [props]);

  if (props.variant === "self_hosted") {
    const { controllerSites, savingControllerMappings } = props;
    return (
      <div
        className="rounded-xl border bg-card p-5 shadow-xs"
        data-testid="unifi-controller-mapping-card"
      >
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold">
            {t("unifiIntegration.siteMapping")}
          </h2>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium hover:bg-muted"
            data-testid="unifi-controller-mapping-refresh"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("common:actions.refresh")}
          </button>
        </div>
        <p className="mb-4 text-sm text-muted-foreground">
          {t("unifiIntegration.mapEachAgentDiscoveredControllerSiteToA")}
        </p>

        <StateRegion label={t("unifiIntegration.siteMapping")}>
        {mappingsState !== "ready" ? unread("unifi-controller-mapping-load-error") : !controllerSites || controllerSites.length === 0 ? (
          <p
            className="py-6 text-sm text-muted-foreground"
            data-testid="unifi-controller-mapping-empty"
          >
            {t("unifiIntegration.noSitesDiscoveredYetOnceTheAssignedAgent")}
          </p>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table
                className="min-w-full divide-y text-sm"
                data-testid="unifi-controller-mapping-table"
              >
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th className="px-3 py-2 font-medium">
                      {t("unifiIntegration.controllerSite")}
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {t("unifiIntegration.breezeSite")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {controllerSites.map((s) => {
                    const key = mapKey(s.collectorId, s.localSiteId);
                    return (
                      <tr key={key} data-testid="unifi-controller-mapping-row">
                        <td className="px-3 py-2">
                          <span className="font-medium">
                            {s.name ?? s.localSiteId}
                          </span>
                          <span className="ml-1 text-xs text-muted-foreground">
                            {s.localSiteId}
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <select
                            value={selection[key] ?? ""}
                            onChange={(e) =>
                              setSelection((prev) => ({
                                ...prev,
                                [key]: e.target.value,
                              }))
                            }
                            className="h-9 w-full max-w-xs rounded-md border bg-background px-2 text-sm"
                            data-testid="unifi-controller-mapping-select"
                          >
                            <option value="">
                              {t("unifiIntegration.notMapped")}
                            </option>
                            {sitesByOrg.map((group) => (
                              <optgroup key={group.id} label={group.name}>
                                {group.sites.map((site) => (
                                  <option key={site.id} value={site.id}>
                                    {site.name}
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="mt-4 flex items-center gap-3 border-t pt-4">
              <button
                type="button"
                onClick={() => void onSave()}
                disabled={savingControllerMappings}
                className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                data-testid="unifi-controller-mapping-save"
              >
                {savingControllerMappings ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Plug className="h-4 w-4" />
                )}
                {t("unifiIntegration.saveMappings")}
              </button>
            </div>
          </>
        )}
        </StateRegion>
      </div>
    );
  }

  const {
    hosts,
    hostsLoading,
    hostsError,
    hostsRejectedKeys = [],
    savingMappings,
    hostsComplete = true,
    hostKeys = [],
    siteSuggestions,
    onAcceptSuggestion,
    onAcceptSuggestions,
    hostsSummary,
  } = props;
  const keyLabel = (id: string) =>
    hostKeys.find((k) => k.id === id)?.label ?? id;
  return (
    <div
      className="rounded-xl border bg-card p-5 shadow-xs"
      data-testid="unifi-mapping-card"
    >
      <div className="flex items-center gap-2">
        <h2 className="text-lg font-semibold">
          {t("unifiIntegration.siteMapping")}
        </h2>
        {reviewLists.items.length > 0 && (
          <button
            type="button"
            data-testid="unifi-mapping-review-suggestions"
            onClick={() => setReviewOpen(true)}
            className="h-8 rounded-md border px-3 text-xs font-medium hover:bg-muted"
          >
            {t("externalMatch.reviewButton", { count: reviewLists.items.length })}
          </button>
        )}
        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={hostsLoading}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
          data-testid="unifi-mapping-refresh"
        >
          <RefreshCw
            className={
              hostsLoading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"
            }
          />
          {t("common:actions.refresh")}
        </button>
      </div>
      <p
        className={
          hostsSummary
            ? "mb-2 text-sm text-muted-foreground"
            : "mb-4 text-sm text-muted-foreground"
        }
      >
        {t("unifiIntegration.mapEachDiscoveredUniFiSiteToABreeze")}
      </p>
      {hostsSummary && (
        <p
          data-testid="unifi-mapping-summary"
          className="mb-4 text-xs text-muted-foreground"
        >
          {t("externalMatch.summary", {
            unmapped: hostsSummary.unmapped,
            suggested: hostsSummary.suggested,
          })}
        </p>
      )}
      <RestrictedKeyNotice className="mb-4" />

      {!hostsComplete && (
        <div
          className="mb-4 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
          data-testid="unifi-hosts-incomplete-banner"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t("unifiIntegration.hostsIncompleteBanner")}</span>
        </div>
      )}

      <StateRegion label={t("unifiIntegration.siteMapping")}>
      {mappingsState === "error" ? unread("unifi-mapping-load-error") : hostsLoading ? (
        <div
          className="flex items-center gap-2 py-6 text-sm text-muted-foreground"
          data-testid="unifi-mapping-loading"
        >
          <Loader2 className="h-4 w-4 animate-spin" />{" "}
          {t("unifiIntegration.loadingUniFiSites")}
        </div>
      ) : hostsError ? (
        <div
          className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
          data-testid="unifi-mapping-error"
        >
          {hostsRejectedKeys.length > 0 ? (
            <>
              {t("unifiIntegration.hostsKeysRejected", {
                keys: hostsRejectedKeys.join(", "),
              })}{" "}
              <button
                type="button"
                className="font-medium underline"
                data-testid="unifi-mapping-error-keys-link"
                onClick={() => {
                  const card = document.getElementById("unifi-keys-card");
                  if (card) scrollWithinNearest(card, { block: "start" });
                }}
              >
                {t("unifiIntegration.hostsKeysRejectedAction")}
              </button>
            </>
          ) : (
            hostsError
          )}
        </div>
      ) : mappingsState === "loading" ? unread("unifi-mapping-load-error") : !hosts || hosts.length === 0 ? (
        <p
          className="py-6 text-sm text-muted-foreground"
          data-testid="unifi-mapping-empty"
        >
          {t("unifiIntegration.noUniFiHostsOrSitesWereDiscoveredFor")}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table
              className="min-w-full divide-y text-sm"
              data-testid="unifi-mapping-table"
            >
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">
                    {t("unifiIntegration.unifiHost")}
                  </th>
                  <th className="px-3 py-2 font-medium">
                    {t("unifiIntegration.unifiSite")}
                  </th>
                  <th className="px-3 py-2 font-medium">
                    {t("unifiIntegration.breezeSite")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {hosts.flatMap((h) =>
                  h.sites.map((s) => {
                    const key = mapKey(h.id, s.id);
                    const sug = siteSuggestions?.get(key);
                    // An unmapped ambiguous row's dropdown offers only its
                    // candidates (same rule as the backup mapping screen);
                    // once a person picks, the full list returns.
                    const candidateOrgIds =
                      sug && !selection[key] && sug.status === "ambiguous"
                        ? new Set(sug.candidates.map((c) => c.orgId))
                        : null;
                    const orgGroups = candidateOrgIds
                      ? sitesByOrg.filter((g) => candidateOrgIds.has(g.id))
                      : sitesByOrg;
                    return (
                      <tr key={key} data-testid="unifi-mapping-row">
                        <td className="px-3 py-2">
                          <span className="font-medium">{h.name}</span>
                          {h.model && (
                            <span
                              className="ml-2 text-xs text-muted-foreground"
                              data-testid="unifi-mapping-host-model"
                            >
                              {h.model}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                          {s.name}
                          {(s.keyIds ?? []).map((id) => (
                            <span
                              key={id}
                              className="ml-2 rounded-full border bg-muted px-2 py-0.5 text-xs"
                              data-testid="unifi-mapping-via-chip"
                            >
                              {t("unifiIntegration.viaKey", {
                                label: keyLabel(id),
                              })}
                            </span>
                          ))}
                        </td>
                        <td className="px-3 py-2">
                          <select
                            value={selection[key] ?? ""}
                            onChange={(e) =>
                              setSelection((prev) => ({
                                ...prev,
                                [key]: e.target.value,
                              }))
                            }
                            className="h-9 w-full max-w-xs rounded-md border bg-background px-2 text-sm"
                            data-testid="unifi-mapping-select"
                          >
                            <option value="">
                              {t("unifiIntegration.notMapped")}
                            </option>
                            {orgGroups.map((group) => (
                              <optgroup key={group.id} label={group.name}>
                                {group.sites.map((site) => (
                                  <option key={site.id} value={site.id}>
                                    {site.name}
                                  </option>
                                ))}
                              </optgroup>
                            ))}
                          </select>
                          {(() => {
                            if (!sug || selection[key]) return null;
                            if (sug.status === "match") {
                              return (
                                <div className="mt-1" data-testid="unifi-mapping-suggestion">
                                  <SuggestionChip
                                    label={t("externalMatch.suggested", { target: sug.orgName })}
                                    detail={t("externalMatch.matchedOn", { key: sug.matchKey })}
                                    onAccept={
                                      onAcceptSuggestion
                                        ? () => onAcceptSuggestion(key, sug.orgId)
                                        : undefined
                                    }
                                    disabled={savingMappings}
                                    testId="unifi-mapping-suggestion-chip"
                                  />
                                </div>
                              );
                            }
                            if (sug.status === "ambiguous") {
                              return (
                                <div className="mt-1" data-testid="unifi-mapping-suggestion-ambiguous">
                                  <SuggestionChip
                                    label={t("externalMatch.possibleMatches", {
                                      count: sug.candidates.length,
                                    })}
                                    detail={sug.candidates.map((c) => c.orgName).join(", ")}
                                    testId="unifi-mapping-suggestion-chip"
                                  />
                                </div>
                              );
                            }
                            // Contested never fires for sites (many_to_one),
                            // but the API type allows it — render it instead
                            // of silently dropping the row's only signal.
                            return (
                              <div className="mt-1" data-testid="unifi-mapping-suggestion-contested">
                                <SuggestionChip
                                  label={t("externalMatch.alsoMatches", {
                                    names: sug.contestedWith.map((w) => w.unifiSiteName).join(", "),
                                  })}
                                  detail={t("externalMatch.matchedOn", { key: sug.matchKey })}
                                  testId="unifi-mapping-suggestion-chip"
                                />
                              </div>
                            );
                          })()}
                        </td>
                      </tr>
                    );
                  }),
                )}
              </tbody>
            </table>
          </div>
          <div className="mt-4 flex items-center gap-3 border-t pt-4">
            <button
              type="button"
              onClick={() => void onSave()}
              disabled={savingMappings}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              data-testid="unifi-mapping-save"
            >
              {savingMappings ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plug className="h-4 w-4" />
              )}
              {t("unifiIntegration.saveMappings")}
            </button>
          </div>
        </>
      )}
      </StateRegion>

      <SuggestedMatchReviewModal
        open={reviewOpen}
        items={reviewLists.items}
        blocked={reviewLists.blocked}
        onConfirm={async (keys) => {
          await onAcceptSuggestions?.(keys);
          setReviewOpen(false);
        }}
        onClose={() => setReviewOpen(false)}
        testIdPrefix="unifi-mapping"
      />
    </div>
  );
}
