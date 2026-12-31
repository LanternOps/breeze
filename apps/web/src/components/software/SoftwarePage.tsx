import { useCallback, useEffect, useRef, useState } from "react";
import { usePageHistory } from "@/lib/usePageHistory";
import { Package, ShieldCheck } from "lucide-react";
import SoftwareInventory from "./SoftwareInventory";
import ComplianceDashboard from "./ComplianceDashboard";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useHashState } from "@/lib/useHashState";
import { useOrgStore } from "../../stores/orgStore";
import { inventoryTabHash, readSiteHash, withoutSiteHash } from "./softwareDeviceList";
type Tab = "inventory" | "policies";

const VALID_TABS: Tab[] = ["inventory", "policies"];

/** The tab a hash (no leading `#`) names: only its leading token does. */
function tabFromHash(hash: string): Tab | undefined {
  const lead = hash.split("&")[0] as Tab;
  return VALID_TABS.includes(lead) ? lead : undefined;
}

type Prefill = {
  name: string;
  vendor?: string;
  mode?: string;
};
export default function SoftwarePage({
  defaultTab = "inventory",
}: {
  defaultTab?: Tab;
}) {
  usePageHistory();
  useTranslation("policies");
  // The hash is not available during SSR, so the tab starts at the
  // server-rendered default and adopts the hash post-mount (pre-paint) —
  // reading it in the useState initializer caused a hydration mismatch on
  // deep links to a non-default tab (#2421). The hook also syncs back/forward
  // + external hash changes.
  // Only the leading token names the tab: `#inventory&app=<name>` is the
  // inventory with an application drawer open.
  const [tab, setTab] = useHashState<Tab>(defaultTab, tabFromHash);
  const [prefill, setPrefill] = useState<Prefill | null>(null);

  // The inventory as the person left it (filter, search, sort, page, site). Another
  // tab's address does not carry it, so it is held here for as long as the page is open.
  const inventoryHash = useRef("#inventory");
  useEffect(() => {
    // A link or Back leaves the inventory too; `oldURL` is the address it had.
    const onHashChange = ({ oldURL }: HashChangeEvent) => {
      const at = (hash: string) => tabFromHash(hash.replace(/^#/, "")) ?? defaultTab;
      if (!oldURL || at(window.location.hash) === "inventory") return;
      const { pathname, hash: left } = new URL(oldURL);
      // Another page's address says nothing about the inventory.
      if (pathname !== window.location.pathname) return;
      if (at(left) === "inventory") inventoryHash.current = inventoryTabHash(left);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [defaultTab]);

  // The organization of each site the inventory read (null: it could not be read).
  const siteOrgs = useRef(new Map<string, string | null>());
  const handleSiteRead = useCallback((siteId: string, orgId: string | null) => {
    siteOrgs.current.set(siteId, orgId);
  }, []);
  // A site in the hash moves the header to its organization when the list mounts. The
  // tab is not a link to a site: a site of an organization that is not selected, or
  // one not read yet, stays out. One that cannot be read moves nothing and shows as that.
  const rememberedInventory = () => {
    const site = readSiteHash(inventoryHash.current);
    if (!site) return inventoryHash.current;
    const owner = siteOrgs.current.get(site);
    if (owner === null || (owner !== undefined && owner === useOrgStore.getState().currentOrgId)) return inventoryHash.current;
    return `#${withoutSiteHash(inventoryHash.current)}`;
  };

  // Reflect the tab in the URL hash so it's deep-linkable and the contextual
  // help button resolves to the right doc (inventory vs. software policies).
  const selectTab = (next: Tab) => {
    if (next === "inventory" && tab === "inventory") return;
    if (typeof window !== "undefined") {
      if (tab === "inventory") inventoryHash.current = inventoryTabHash(window.location.hash);
      window.location.hash = next === "inventory" ? rememberedInventory() : next;
    }
    setTab(next);
  };

  const handleSwitchToPolicies = (data?: Prefill) => {
    setPrefill(data ?? null);
    selectTab("policies");
  };
  const tabs: {
    key: Tab;
    label: string;
    icon: typeof Package;
  }[] = [
    {
      key: "inventory",
      label: i18n.t("policies:software.softwarePage.inventory"),
      icon: Package,
    },
    {
      key: "policies",
      label: i18n.t("policies:software.softwarePage.policies"),
      icon: ShieldCheck,
    },
  ];
  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {i18n.t("policies:software.softwarePage.software")}
          </h1>
          <p className="text-sm text-muted-foreground">
            {tab === "inventory"
              ? i18n.t(
                  "policies:software.softwarePage.aggregateViewOfSoftwareInstalledAcrossAll",
                )
              : i18n.t(
                  "policies:software.softwarePage.enforceAllowlistAndBlocklistControlsAcrossManaged",
                )}
          </p>
        </div>
      </div>

      <div className="flex gap-1 border-b">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => {
              if (t.key !== tab) setPrefill(null);
              selectTab(t.key);
            }}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium transition-colors ${
              tab === t.key
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:border-muted hover:text-foreground"
            }`}
          >
            <t.icon className="h-4 w-4" />
            {t.label}
          </button>
        ))}
      </div>

      {tab === "inventory" && (
        <SoftwareInventory onSwitchToPolicies={handleSwitchToPolicies} onSiteRead={handleSiteRead} />
      )}
      {tab === "policies" && <ComplianceDashboard prefill={prefill} />}
    </div>
  );
}
