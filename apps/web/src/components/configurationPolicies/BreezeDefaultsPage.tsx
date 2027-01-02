import { useCallback, useEffect, useState } from "react";
import { ShieldCheck, Layers } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { usePermissions } from "@/lib/permissions";
import { friendlyFetchError } from "../../lib/utils";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import Breadcrumbs from "../layout/Breadcrumbs";
import { PageHeader } from "../shared/PageHeader";
import { NoMatchState } from "../shared/states";
import { formatNumber } from "@/lib/i18n/format";
import { FEATURE_META, type FeatureType } from "./featureTabs/types";
import { policyBreadcrumbs } from "./page/PolicyHeader";
type BaselineFeature = {
  featureType: string;
  label: string;
  applied: boolean;
  inlineSettings: Record<string, unknown> | null;
  behavior: string;
};
const PAGE = "policies:configurationPolicies.breezeDefaultsPage";
/** The name of a setting. One that this page does not know yet is shown by the words of its stored key. */
function settingName(path: string[]): string {
  const words = path.join(" ").replace(/_/g, " ").replace(/([A-Z])/g, " $1").trim().toLowerCase();
  return i18n.t(/* i18n-dynamic */ `${PAGE}.settings.${path.join("_")}`, { defaultValue: words });
}
function settingValue(path: string[], value: unknown): string {
  if (Array.isArray(value)) return i18n.t("policies:configurationPolicies.breezeDefaultsPage.items", { count: value.length });
  if (value === true) return i18n.t("policies:configurationPolicies.breezeDefaultsPage.on");
  if (value === false) return i18n.t("policies:configurationPolicies.breezeDefaultsPage.off");
  if (typeof value === "number") return formatNumber(value);
  return i18n.t(/* i18n-dynamic */ `${PAGE}.settingValues.${[...path, String(value)].join("_")}`, { defaultValue: String(value) });
}
/** Every setting of a default, one line each; a group of settings gives a line for each of its own. */
function summarize(settings: Record<string, unknown> | null, group: string[] = []): string[] {
  return Object.entries(settings ?? {}).flatMap(([key, value]): string[] => {
    const path = [...group, key];
    if (value === null || value === undefined) return [];
    if (typeof value === "object" && !Array.isArray(value)) return summarize(value as Record<string, unknown>, path);
    return [i18n.t("policies:configurationPolicies.breezeDefaultsPage.settingLine", {
      setting: settingName(path),
      value: settingValue(path, value),
    })];
  });
}
/** The feature in the words of the policy page. */
function featureName(feature: BaselineFeature): string {
  return FEATURE_META[feature.featureType as FeatureType]?.label ?? feature.label;
}
/**
 * What the default does, translated. The server owns this text: when it says something
 * else than the text that was translated, its own words are shown instead of an old translation.
 */
function behaviorText(feature: BaselineFeature): string {
  const key = `${PAGE}.behaviors.${feature.featureType}`;
  const translated = i18n.t(/* i18n-dynamic */ key, { lng: "en", defaultValue: "" }) === feature.behavior;
  return translated ? i18n.t(/* i18n-dynamic */ key) : feature.behavior;
}
/** A default that applies and only switches things off is no active one. */
function badgeOf(feature: BaselineFeature): "activeDefault" | "offByDefault" | "notEnforced" {
  if (!feature.applied) return "notEnforced";
  const values = Object.values(feature.inlineSettings ?? {});
  return values.length > 0 && values.every((value) => value === false) ? "offByDefault" : "activeDefault";
}
/** An answer without the list of features. */
const NO_FEATURES = new Error("the baseline answer carried no features");
export default function BreezeDefaultsPage() {
  useTranslation("policies");
  const [search, setSearch] = useState("");
  const { can, permissions } = usePermissions();
  // UX only; the create route re-checks. An unknown permission list is left to the server.
  const canCreate = permissions === undefined || can("devices", "write");
  const [features, setFeatures] = useState<BaselineFeature[]>([]);
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [error, setError] = useState<unknown>();
  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const res = await fetchWithAuth("/configuration-policies/baseline");
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const data = await res.json();
      // Surface a malformed 200 (missing/non-array features) as an error rather
      // than silently rendering an empty page — this endpoint always returns a
      // populated array, so a non-array means schema drift or a broken response.
      if (!Array.isArray(data.features)) {
        throw NO_FEATURES;
      }
      setFeatures(data.features);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const wanted = search.trim().toLowerCase();
  const shown = features.filter((f) => `${featureName(f)} ${behaviorText(f)}`.toLowerCase().includes(wanted));
  return (
    <div className="space-y-6">
      <Breadcrumbs items={policyBreadcrumbs(i18n.t("policies:configurationPolicies.breezeDefaultsPage.breezeDefaults"))} />
      <PageHeader
        icon={<Layers className="h-5 w-5" />}
        title={i18n.t("policies:configurationPolicies.breezeDefaultsPage.breezeDefaults")}
        description={i18n.t("policies:configurationPolicies.breezeDefaultsPage.howDevicesBehaveOutOfTheBox")}
      />
      {loading ? (
        <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      ) : error !== undefined ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">
            {error === NO_FEATURES
              ? i18n.t("policies:configurationPolicies.breezeDefaultsPage.receivedAnInvalidResponseFromTheServer")
              : friendlyFetchError(error)}
          </p>
          <button
            type="button"
            onClick={load}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {i18n.t("common:actions.retry")}
          </button>
        </div>
      ) : (
        <>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label={i18n.t("policies:configurationPolicies.breezeDefaultsPage.searchFeatures")}
            placeholder={i18n.t("policies:configurationPolicies.breezeDefaultsPage.searchFeatures")}
            data-testid="breeze-defaults-search"
            className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-80"
          />
          {shown.length === 0 && (
            <NoMatchState
              object={i18n.t("policies:configurationPolicies.breezeDefaultsPage.features")}
              onClearFilters={() => setSearch("")}
              testId="breeze-defaults-no-match"
            />
          )}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map((f) => {
          const settings = summarize(f.inlineSettings);
          const badge = badgeOf(f);
          return (
            <div
              key={f.featureType}
              className="rounded-lg border bg-card p-5 shadow-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <h4 className="font-semibold">{featureName(f)}</h4>
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${badge === "activeDefault" ? "bg-primary/10 text-primary" : "bg-muted/50 text-muted-foreground"}`}
                >
                  {badge === "activeDefault" ? <ShieldCheck className="h-3 w-3" /> : null}
                  {i18n.t(/* i18n-dynamic */ `policies:configurationPolicies.breezeDefaultsPage.${badge}`)}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{behaviorText(f)}</p>
              {settings.length > 0 && (
                <ul className="mt-3 space-y-0.5 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                  {settings.map((s) => (
                    <li key={s}>
                      {s}
                    </li>
                  ))}
                </ul>
              )}
              {canCreate && <a
                href={`/configuration-policies/new?feature=${encodeURIComponent(f.featureType)}`}
                className="mt-3 inline-block text-xs font-medium text-primary hover:underline"
              >
                {i18n.t(
                  "policies:configurationPolicies.breezeDefaultsPage.createOverridePolicy",
                )}
              </a>}
            </div>
          );
        })}
          </div>
        </>
      )}
    </div>
  );
}
