import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Search,
  Package,
  X,
  Rocket,
  Plus,
  Trash2,
  Pencil,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { runAction, handleActionError } from "../../lib/runAction";
import { useHashState } from "@/lib/useHashState";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { Dialog } from "../shared/Dialog";
import { useDiscardGuard } from "../settings/useDiscardGuard";
import { useUnsavedGuard } from "../settings/partnerSettings/useUnsavedGuard";
import { withoutPickerHash } from "./deploymentWizard/DeploymentDevicePicker";
import { PageHeader } from "../shared/PageHeader";
import { ScopeBadge } from "../shared/ScopeBadge";
import { FilterSelect } from "../shared/FilterSelect";
import { ListPager } from "../shared/list/ListPager";
import { useKnownTotal } from "../shared/list/useKnownTotal";
import { EmptyState, ErrorState, LoadErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromThrown, readBody, useRead, type LoadError } from "../shared/states";
import DeploymentWizard from "./DeploymentWizard";
import DeploymentList from "./DeploymentList";
import DeploymentSummaryCards from "./DeploymentSummaryCards";
import DeploymentProgress from "./DeploymentProgress";
import FleetRequestView from "./fleetDeployment/FleetRequestView";
import SoftwareVersionManager from "./SoftwareVersionManager";
import AddPackageModal, { type CreatedPackage } from "./AddPackageModal";
import EditPackageDialog, { isWebAddress } from "./EditPackageDialog";
import {
  isIntegrationProvider,
  type IntegrationProvider,
} from "./providerBranding";
import { useEdrReadiness } from "./useEdrReadiness";
import BuiltinPackageDetail from "./BuiltinPackageDetail";
import KeyedBuiltinDetail from "./KeyedBuiltinDetail";
import {
  BuiltinIconTile,
  BuiltinPill,
  ReadinessPill,
  isBuiltinItem,
} from "./builtinPresentation";
import BuiltinPackagesPanel, { type BuiltinPackageRow } from "./BuiltinPackagesPanel";
import { useDefaultOwnerScope } from "../../hooks/useDefaultOwnerScope";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { markHistoryEntry, pushUrl, replaceUrl } from '../../lib/replaceUrl';
import { claimSamePageHistory } from '../../lib/samePageHistory';
import { usePageHistory } from '../../lib/usePageHistory';
import { usePermissions } from "../../lib/permissions";
import { parseDeployHash, takeSelection, type HandoffSelection } from "../../lib/selectionHandoff";
import type { DeviceListQuery } from "@breeze/shared";
import { deviceActionFor } from "../devices/list/deviceActions";
import { resolveMatchingTargets } from "../devices/list/deviceListTargets";
import { MatchingConfirmDialog } from "../devices/list/MatchingConfirmDialog";
import {
  FIRST_CATALOG_VIEW,
  LIBRARY_PAGE_SIZE,
  LIBRARY_PAGE_SIZES,
  SOURCE_FILTERS,
  catalogHash,
  isSourceFilter,
  parseCatalogHash,
  type CatalogListView,
  type SourceFilter,
} from "./catalogLinks";
import { DEPLOYMENT_LIST_TAB, deploymentHash, fleetRequestHash, parseDeploymentsTarget, type DeploymentTarget } from "./deploymentLinks";
import { showToast } from "../shared/Toast";
import { applyOrgSwitch, consumeSwitchToast } from "../../lib/orgSwitch";
import { useOrgStore } from "../../stores/orgStore";
import type { MatchingResolution } from "../shared/list/types";
type SoftwareItem = {
  id: string;
  /** Owning org for an org-scoped (non-built-in) package; unset for partner-scoped built-ins. */
  orgId?: string;
  name: string;
  vendor: string;
  category: string;
  description: string;
  websiteUrl: string;
  iconUrl: string;
  isManaged: boolean;
  createdAt: string;
  /** Belongs to an integration, also one that this page has no name for. */
  ofIntegration: boolean;
  /** Set for built-in integration packages (e.g. Huntress, SentinelOne). */
  integrationProvider?: IntegrationProvider;
  /** #6958: set for Breeze-pinned built-ins (e.g. 'controld_windows'); immutable outside system scope. */
  builtinPackageKey?: string;
  partnerId?: string;
  /** Number of uploaded versions; built-in S1 needs >=1 before it can deploy. */
  versionCount?: number;
  /** Enabled winget/Homebrew install methods (GET /software/catalog aggregate). */
  methodCount?: number;
  /** Distinct enabled method kinds, e.g. ['winget', 'homebrew_cask']. */
  methodKinds?: string[];
};
/**
 * Manager labels for a card's install-method kinds. Both Homebrew kinds collapse
 * into one "brew" badge — the cask/formula split is an implementation detail the
 * catalog grid has no room (or need) to surface.
 */
function packageManagerBadges(item: SoftwareItem): string[] {
  const labels = new Set<string>();
  for (const kind of item.methodKinds ?? []) {
    if (kind === "winget") labels.add("winget");
    else if (kind.startsWith("homebrew")) labels.add("brew");
  }
  return Array.from(labels);
}
/**
 * A built-in package whose installer binary must be uploaded before it can deploy
 * (SentinelOne ships no derivable download URL — the partner uploads the MSI once).
 */
const needsInstallerUpload = (item: SoftwareItem): boolean =>
  item.integrationProvider === "sentinelone" && (item.versionCount ?? 0) === 0;
/**
 * Hash grammar for /software (URL state lives in the hash per repo convention):
 *   (empty) | #catalog[&source=…][&search=…][&category=…][&page=…][&size=…][&package=<id>[&packageTab=versions]]
 *                          → Catalog tab (default), with its filters, its page and
 *                            the open package (`catalogLinks.ts`)
 *   #deployments[&status=…][&type=…][&from=…][&to=…][&page=…]
 *                          → Deployments tab: summary cards + deployment list, with
 *                            the list's filters and page (`deploymentLinks.ts`)
 *   #deployment=<id>[&org=<orgId>][&fleet-request=<id>]
 *                          → Deployments tab: a single deployment's progress
 *                            (`deploymentLinks.ts`); Back goes to the fleet
 *                            request it was opened from
 *   #fleet-request=<id>    → Deployments tab: one fleet request, per organization (#13183)
 *   #deploy=@<nonce>       → consumed on arrival (#13852): the device list's
 *                            selection, stored by `lib/selectionHandoff.ts`.
 *                            Ticked ids open the deploy wizard with those
 *                            devices pre-selected; "all matching" is resolved
 *                            through /devices/query/targets and confirmed
 *                            first. The hash is cleared via replaceState and
 *                            the stored selection deleted.
 *   #deploy=<id>,<id>,...  → consumed on arrival (#2866): opens the deploy
 *                            wizard with those devices pre-selected, then the
 *                            hash is cleared the same way (links written
 *                            before the reference form; up to 200 ids).
 *   #deploy=<id>&org=<org> → the same, from a device's record: switches the
 *                            header to the device's organization first.
 *   #versions=<catalogId>  → that package on its Versions tab (the Security
 *                            Agents "upload the SentinelOne MSI" link, #6960)
 */
type CatalogView =
  | ({ tab: "catalog" } & CatalogListView)
  | ({ tab: "deployments" } & Partial<DeploymentTarget>);

const SOURCE_LABEL_KEYS: Record<SourceFilter, string> = {
  winget: "policies:software.softwareCatalog.sourceWinget",
  brew: "policies:software.softwareCatalog.sourceBrew",
  installer: "policies:software.softwareCatalog.sourceInstaller",
};

function parseCatalogView(hash: string): CatalogView | undefined {
  if (hash.split("&")[0] === DEPLOYMENT_LIST_TAB) return { tab: "deployments" };
  const target = parseDeploymentsTarget(hash);
  if (target) return { tab: "deployments", ...target };
  const catalog = parseCatalogHash(hash);
  if (catalog) return { tab: "catalog", ...catalog };
  return undefined;
}
const categoryStyles: Record<string, string> = {
  browser: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  utility: "bg-amber-500/20 text-amber-700 border-amber-500/40",
  developer: "bg-purple-500/20 text-purple-700 border-purple-500/40",
  communication: "bg-emerald-500/20 text-emerald-700 border-emerald-500/40",
  security: "bg-red-500/20 text-red-700 border-red-500/40",
  productivity: "bg-slate-500/20 text-slate-700 border-slate-500/40",
  compression: "bg-orange-500/20 text-orange-700 border-orange-500/40",
  media: "bg-pink-500/20 text-pink-700 border-pink-500/40",
};
function toSoftwareItem(item: Record<string, unknown>): SoftwareItem {
  return {
    id: String(item.id),
    orgId: item.orgId ? String(item.orgId) : undefined,
    name: String(item.name ?? ""),
    vendor: String(item.vendor ?? ""),
    category: String(item.category ?? ""),
    description: String(item.description ?? ""),
    websiteUrl: String(item.websiteUrl ?? ""),
    iconUrl: String(item.iconUrl ?? ""),
    isManaged: item.isManaged === true,
    createdAt: String(item.createdAt ?? ""),
    ofIntegration: Boolean(item.integrationProvider),
    integrationProvider:
      item.integrationProvider === "huntress" ||
      item.integrationProvider === "sentinelone"
        ? item.integrationProvider
        : undefined,
    builtinPackageKey:
      typeof item.builtinPackageKey === "string" && item.builtinPackageKey
        ? item.builtinPackageKey
        : undefined,
    partnerId: item.partnerId ? String(item.partnerId) : undefined,
    versionCount:
      item.versionCount != null ? Number(item.versionCount) : undefined,
    methodCount:
      item.methodCount != null ? Number(item.methodCount) : undefined,
    methodKinds: Array.isArray(item.methodKinds)
      ? item.methodKinds.map(String)
      : undefined,
  };
}

/** What an edit can change, taken from the saved row. */
function editedFields(row: Record<string, unknown>) {
  const { name, vendor, category, description, websiteUrl, iconUrl, isManaged } = toSoftwareItem(row);
  return { name, vendor, category, description, websiteUrl, iconUrl, isManaged };
}

const SEARCH_DEBOUNCE_MS = 300;
/** Another list starts at its first page, and a package that is not on screen is no longer asked for. */
const OTHER_LIST = { page: 1, packageId: undefined, packageTab: "details" } as const;
/** On the history entry that opening a package added: closing it goes back. */
const OPENED_HERE = "softwarePackageOpened";
const openedHere = () => Boolean((window.history.state as Record<string, unknown> | null)?.[OPENED_HERE]);
/** The package managers of its enabled install methods, as they are written. */
const packageManagersOf = (item: SoftwareItem): string[] =>
  packageManagerBadges(item).map((label) => (label === "brew" ? "Homebrew" : label));
/**
 * What the page needs to know of the whole library, whatever page is on
 * screen: the packages of the integrations, and every category.
 */
const LIBRARY_FACTS_URL = "/software/catalog?integrationsOnly=true&includeCategories=true&limit=100";

type LibraryAnswer = { items: SoftwareItem[]; total: number; categories: string[] };

async function readLibrary(url: string): Promise<LibraryAnswer> {
  const body = await readBody<{ data?: unknown; pagination?: { total?: unknown }; categories?: unknown }>(
    await fetchWithAuth(url),
  );
  if (!Array.isArray(body?.data)) throw new Error("software catalog: malformed response");
  return {
    items: body.data.map((item) => toSoftwareItem(item as Record<string, unknown>)),
    total: Number(body.pagination?.total ?? body.data.length),
    categories: Array.isArray(body.categories) ? body.categories.map(String) : [],
  };
}

export default function SoftwareCatalog() {
  useTranslation("policies");
  usePageHistory();
  const { t: tDevices } = useTranslation("devices");
  const { can, permissions } = usePermissions();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  // What is typed over the search of the address, until typing pauses.
  const [draft, setDraft] = useState<{ text: string; over: string } | null>(null);
  // The package that was opened, once it is read; the address says whether it is open.
  const [openedPackage, setOpenedPackage] = useState<SoftwareItem | null>(null);
  // #6958: Breeze-pinned built-ins panel (partner scope only) and its rows,
  // which the keyed-card detail reads for required variables / uninstall.
  const { isPartnerScope } = useDefaultOwnerScope();
  const [builtinRows, setBuiltinRows] = useState<BuiltinPackageRow[]>([]);
  const [showDeployWizard, setShowDeployWizard] = useState(false);
  // The package whose Deploy was pressed, with its name as it was then: the
  // list may show other packages by the time the wizard asks.
  const [deployPackage, setDeployPackage] = useState<{ id: string; name: string; orgId?: string } | undefined>();
  // Devices carried over from a device-list bulk selection (#2866); seeds the
  // wizard's target step when the modal was opened via #deploy=<ids>.
  const [deployDeviceIds, setDeployDeviceIds] = useState<
    string[] | undefined
  >();
  const [showAddModal, setShowAddModal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<SoftwareItem | null>(null);
  const [confirmShare, setConfirmShare] = useState<SoftwareItem | null>(null);
  const [sharing, setSharing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Catalog vs. Deployments tab (+ selected deployment), driven by the URL
  // hash so deep links and back/forward work (see parseCatalogView).
  const [view, setView] = useHashState<CatalogView>(
    { tab: "catalog", ...FIRST_CATALOG_VIEW },
    parseCatalogView,
  );
  // The library as it was left, also while the deployments are on screen.
  const lastCatalogView = useRef<CatalogListView>(FIRST_CATALOG_VIEW);
  if (view.tab === "catalog") lastCatalogView.current = view;
  const { source: sourceFilter, search, category, page, pageSize, packageTab } = lastCatalogView.current;
  const openPackageId = view.tab === "catalog" ? view.packageId : undefined;
  const selectedSoftware = openedPackage && openedPackage.id === openPackageId ? openedPackage : null;
  // What is typed and not yet in the address.
  const pendingSearch = useRef<string | undefined>(undefined);
  /** Changes the library's address. `push`: Back returns to how it was before. */
  const changeCatalog = useCallback((change: Partial<CatalogListView>, { push = false } = {}) => {
    const replace = (to: CatalogListView) =>
      replaceUrl(window.location.pathname + window.location.search + catalogHash(to));
    let from = parseCatalogHash(window.location.hash) ?? lastCatalogView.current;
    if (push && pendingSearch.current !== undefined) {
      // Back returns to the list with the typed text, also when typing had not paused.
      from = { ...from, ...OTHER_LIST, search: pendingSearch.current };
      replace(from);
    }
    const next = { ...from, ...change };
    if (push) window.location.hash = catalogHash(next);
    else replace(next);
    setView({ ...next, tab: "catalog" });
  }, [setView]);
  const openPackage = (item: SoftwareItem) => {
    setOpenedPackage(item);
    changeCatalog({ packageId: item.id, packageTab: "details" }, { push: true });
    markHistoryEntry({ [OPENED_HERE]: true });
  };
  const closePackage = () => {
    if (!openedHere()) {
      changeCatalog({ packageId: undefined, packageTab: "details" });
      return;
    }
    // Closed at once: a second press must not go back once more.
    setView({ ...lastCatalogView.current, tab: "catalog", packageId: undefined, packageTab: "details" });
    window.history.back();
  };
  // An upload or a save of a version runs: leaving its tab asks first.
  const [versionsBusy, setVersionsBusy] = useState(false);
  const [askedToLeave, setAskedToLeave] = useState<{ leave: () => void } | null>(null);
  const leaveVersions = (leave: () => void) => {
    if (versionsBusy) setAskedToLeave({ leave });
    else leave();
  };
  // Nothing is lost any more: nothing to ask.
  if (askedToLeave && !versionsBusy) setAskedToLeave(null);
  const closePackageRef = useRef(closePackage);
  closePackageRef.current = closePackage;
  // Back within the page. To another page, a link or a closed tab: the version manager's own guard.
  useEffect(() => {
    if (!versionsBusy) return undefined;
    const { pathname, search: queryString } = window.location;
    const marks = openedHere() ? { [OPENED_HERE]: true } : undefined;
    return claimSamePageHistory(() => {
      if (window.location.pathname !== pathname || window.location.search !== queryString) return false;
      // The address has moved already: the package's own is put back, and the question asked over it.
      pushUrl(pathname + queryString + catalogHash(lastCatalogView.current), marks);
      setAskedToLeave({ leave: () => closePackageRef.current() });
      return true;
    }, { first: true });
  }, [versionsBusy]);
  const openDeploy = (item?: SoftwareItem) => {
    setDeployPackage(item && { id: item.id, name: item.name, orgId: item.orgId });
    setDeployDeviceIds(undefined);
    setShowDeployWizard(true);
  };
  // The numbers above the deployments and the list below are read again together.
  const [deploymentsChanged, setDeploymentsChanged] = useState(0);
  const noteDeploymentsChanged = useCallback(() => setDeploymentsChanged((n) => n + 1), []);
  const closeDeployWizard = () => {
    // What was deployed in it belongs in the list behind it.
    noteDeploymentsChanged();
    setShowDeployWizard(false);
    setDeployPackage(undefined);
    setDeployDeviceIds(undefined);
  };
  // A deployment that was begun is lost with the window: closing it, or leaving the page, asks first.
  const [wizardUnfinished, setWizardUnfinished] = useState(false);
  // While it is being created closing would not stop it, so the window stays until the answer.
  const [wizardCreating, setWizardCreating] = useState(false);
  const discardQuestion = i18n.t("policies:software.deploymentWizard.discardMessage");
  useUnsavedGuard(wizardUnfinished, discardQuestion);
  const { requestClose: requestCloseWizard, discardDialog: discardWizardDialog } = useDiscardGuard({
    dirty: wizardUnfinished,
    busy: wizardCreating,
    onClose: closeDeployWizard,
    question: {
      title: i18n.t("policies:software.deploymentWizard.discardTitle"),
      message: discardQuestion,
      confirmLabel: i18n.t("policies:software.deploymentWizard.discardConfirm"),
    },
  });
  const selectTab = (next: "catalog" | "deployments") => {
    if (next === "catalog") {
      if (view.tab === "catalog") return;
      changeCatalog({ packageId: undefined, packageTab: "details" }, { push: true });
      return;
    }
    window.location.hash = next;
    setView({ tab: "deployments" });
  };
  // The list as it was left, with its filters and page: Back returns to it.
  const listHash = useRef<string>(DEPLOYMENT_LIST_TAB);
  const keepListHash = () => {
    // The wizard is still open here: the filter of its device list is not the deployments'.
    const hash = withoutPickerHash(window.location.hash).replace(/^#/, "");
    if (hash.split("&")[0] === DEPLOYMENT_LIST_TAB) listHash.current = hash;
  };
  const openDeploymentDetail = (id: string, orgId?: string, fleetRequestId?: string) => {
    const target = { deploymentId: id, orgId, fleetRequestId };
    keepListHash();
    if (typeof window !== "undefined") window.location.hash = deploymentHash(target);
    setView({ tab: "deployments", ...target });
  };
  const openFleetRequest = (requestId: string) => {
    keepListHash();
    if (typeof window !== "undefined") window.location.hash = fleetRequestHash(requestId);
    setView({ tab: "deployments", fleetRequestId: requestId });
  };
  const backToDeployments = () => {
    if (typeof window !== "undefined") window.location.hash = listHash.current;
    setView({ tab: "deployments" });
  };
  // "View deployment" from the wizard's success card: close the modal and jump
  // straight to that deployment's progress view.
  const handleViewDeployment = (id: string) => {
    closeDeployWizard();
    openDeploymentDetail(id);
  };
  const handleViewFleetRequest = (requestId: string) => {
    closeDeployWizard();
    openFleetRequest(requestId);
  };
  // The registry's Deploy software (#13852): the confirm's label and limits.
  // The server checks the deploy itself; this page refuses a handed-over
  // selection up front only once the account's permissions are known and do
  // not include deploying, so a slow permissions read never drops it.
  const deployAction = useMemo(
    () => deviceActionFor("deploy-software", { t: tDevices, can: () => true }),
    [tDevices],
  );
  const deployPermitted =
    permissions === undefined || deviceActionFor("deploy-software", { t: tDevices, can }) !== null;
  const openDeployForDevices = (ids: string[]) => {
    setDeployPackage(undefined); // no package preselected — user picks first
    setDeployDeviceIds(ids);
    setShowDeployWizard(true);
  };
  // Devices of a link that names their organization, until the header stands on it.
  const [orgDeploy, setOrgDeploy] = useState<{ ids: string[]; orgId: string } | null>(null);
  // An "all matching" selection handed over by the device list, to resolve.
  const [matchingHandoff, setMatchingHandoff] = useState<Extract<
    HandoffSelection<DeviceListQuery>,
    { mode: "matching" }
  > | null>(null);
  // Its resolution for deploy-software, waiting for the user's confirm.
  const [matchingDeploy, setMatchingDeploy] = useState<MatchingResolution | null>(null);
  // #2866 / #13852: consume a #deploy= hash (a selection carried over from
  // the devices pages) and clear it so a refresh doesn't re-open the wizard.
  useEffect(() => {
    const consumeDeployHash = () => {
      if (!window.location.hash.replace(/^#/, "").startsWith("deploy=")) return;
      const target = parseDeployHash(window.location.hash);
      if (target?.kind === "ids" && target.orgId) {
        setOrgDeploy({ ids: target.ids, orgId: target.orgId });
        return;
      }
      replaceUrl(window.location.pathname + window.location.search);
      if (!target) return;
      if (target.kind === "ids") {
        openDeployForDevices(target.ids);
        return;
      }
      const selection = takeSelection<DeviceListQuery>(target.nonce);
      if (!selection) {
        showToast({ type: "warning", message: i18n.t("devices:deviceListV2.deploy.selectionGone") });
        return;
      }
      if (selection.mode === "ids") {
        if (selection.ids.length > 0) openDeployForDevices(selection.ids);
        else showToast({ type: "warning", message: i18n.t("devices:deviceListV2.deploy.selectionGone") });
        return;
      }
      setMatchingHandoff(selection);
    };
    consumeDeployHash();
    window.addEventListener("hashchange", consumeDeployHash);
    return () => window.removeEventListener("hashchange", consumeDeployHash);
  }, []);
  // Resolve a handed-over "all matching" selection on the server, for
  // deploy-software. A newer hand-off, or leaving the page, drops an older answer.
  const resolveSeq = useRef(0);
  useEffect(() => () => {
    resolveSeq.current += 1;
  }, []);
  useEffect(() => {
    if (!matchingHandoff) return;
    setMatchingHandoff(null);
    if (!deployPermitted || !deployAction) {
      showToast({ type: "error", message: i18n.t("devices:deviceListV2.deploy.unavailable") });
      return;
    }
    const seq = ++resolveSeq.current;
    void resolveMatchingTargets(matchingHandoff.query, matchingHandoff.excluded, "deploy-software").then(
      (resolution) => {
        if (seq === resolveSeq.current) setMatchingDeploy(resolution);
      },
      (err: unknown) => {
        console.error("[software] resolving the device selection for deploy failed", err);
        if (seq !== resolveSeq.current) return;
        showToast({
          type: "error",
          message:
            err instanceof Error && err.message
              ? err.message
              : i18n.t("devices:deviceListV2.matching.requestFailed"),
        });
      },
    );
  }, [matchingHandoff, deployPermitted, deployAction]);
  // The typed text, unless the address has moved on to another search since.
  const query = draft && draft.over === search ? draft.text : search;
  const onCatalog = view.tab === "catalog";
  pendingSearch.current = onCatalog && query.trim() !== search ? query.trim() : undefined;
  useEffect(() => {
    const typed = query.trim();
    if (typed === search || !onCatalog) return undefined;
    const timer = setTimeout(() => {
      setDraft({ text: query, over: typed });
      changeCatalog({ ...OTHER_LIST, search: typed });
    }, typed ? SEARCH_DEBOUNCE_MS : 0);
    return () => clearTimeout(timer);
  }, [query, search, onCatalog, changeCatalog]);
  const filters = {
    ...(search ? { search } : {}),
    ...(category !== "all" ? { category } : {}),
    ...(sourceFilter ? { source: sourceFilter } : {}),
  };
  const library = useRead(
    `/software/catalog?${new URLSearchParams({ page: String(page), limit: String(pageSize), ...filters })}`,
    readLibrary,
  );
  // The pager stays while a page is read and after that failed.
  const libraryTotal = useKnownTotal(JSON.stringify(filters), library.data?.total ?? null);
  // An address can name a page that is no longer there.
  const pastTheEnd = onCatalog && page > 1 && library.data?.items.length === 0 && library.data.total > 0;
  const lastPage = Math.ceil((library.data?.total ?? 0) / pageSize);
  useEffect(() => {
    if (pastTheEnd && lastPage < page) changeCatalog({ page: lastPage });
  }, [pastTheEnd, lastPage, page, changeCatalog]);
  const facts = useRead(LIBRARY_FACTS_URL, readLibrary);
  const { reload: reloadLibrary } = library;
  const { reload: reloadFacts } = facts;
  const rereadLibrary = useCallback(() => {
    reloadLibrary();
    reloadFacts();
  }, [reloadLibrary, reloadFacts]);
  // Gone for the server; not shown until the list is read again.
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(new Set());
  // Saved edits, shown over the list that was read before them until it is read again.
  const [edits, setEdits] = useState<{ over: LibraryAnswer | null; byId: Record<string, ReturnType<typeof editedFields>> }>({
    over: null,
    byId: {},
  });
  const items = useMemo(
    () => library.data?.items
      .filter((item) => !deletedIds.has(item.id))
      .map((item) => (edits.over === library.data && edits.byId[item.id] ? { ...item, ...edits.byId[item.id] } : item)) ?? null,
    [library.data, deletedIds, edits],
  );
  const headerOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const orgListSettled = useOrgStore((s) => s.organizationsLoaded || s.error !== null);
  // The wizard reads and deploys in the header's organization, so a link that
  // names the devices' own moves the header there first and says so.
  useEffect(() => {
    if (!orgDeploy) return;
    const { ids, orgId } = orgDeploy;
    const clearHash = () => replaceUrl(window.location.pathname + window.location.search);
    if (!deployPermitted) {
      setOrgDeploy(null);
      clearHash();
      showToast({ type: "error", message: i18n.t("devices:deviceListV2.deploy.unavailable") });
      return;
    }
    if (orgId === headerOrgId) {
      setOrgDeploy(null);
      clearHash();
      openDeployForDevices(ids);
      return;
    }
    if (!orgListSettled) return; // can't tell yet whether the user can open that organization
    setOrgDeploy(null);
    const target = organizations.find((org) => org.id === orgId);
    if (!target) {
      clearHash();
      showToast({ type: "warning", message: i18n.t("common:layout.org.toast.linkedOrgUnavailable") });
      return;
    }
    // "Switch and stay": this address with its hash, so the page is not left.
    const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    applyOrgSwitch(target.id, i18n.t("common:layout.org.toast.switched", { name: target.name }), here)
      .catch((err: unknown) => {
        // The header moved before the failure, so the wizard still works for the right organization.
        consumeSwitchToast();
        console.error("[software] organization switch for a deploy link failed", err);
      })
      .finally(() => {
        clearHash();
        rereadLibrary();
        openDeployForDevices(ids);
      });
  }, [orgDeploy, headerOrgId, organizations, orgListSettled, rereadLibrary, deployPermitted]);
  // Devices sent here by an account that may not deploy: said at the start, or
  // as soon as its permissions are read, not by the server at the end.
  const deployRefused = deployDeviceIds !== undefined && !deployPermitted;
  useEffect(() => {
    if (!deployRefused) return;
    setShowDeployWizard(false);
    setDeployDeviceIds(undefined);
    showToast({ type: "error", message: i18n.t("devices:deviceListV2.deploy.unavailable") });
  }, [deployRefused]);
  const [editing, setEditing] = useState<SoftwareItem | null>(null);
  // For the deploy wizard, which holds a list of its own.
  const [changedPackage, setChangedPackage] = useState<{ id: string; name: string; vendor: string } | undefined>();
  const canWrite = can("devices", "write");
  const canDeploy = can("devices", "execute");
  const editable = (item: SoftwareItem) =>
    !item.ofIntegration && !isBuiltinItem(item) && canWrite;
  // The server refuses it as well; only an explicit `false` blocks here.
  const partnerWideBlocked = (item: SoftwareItem) => !item.orgId && canManagePartnerWide === false;
  const handleEdited = (id: string, row: Record<string, unknown>) => {
    const fields = editedFields(row);
    const over = library.data;
    setEdits((prev) => ({ over, byId: { ...(prev.over === over ? prev.byId : {}), [id]: fields } }));
    setOpenedPackage((prev) => (prev?.id === id ? { ...prev, ...fields } : prev));
    setDeployPackage((prev) => (prev?.id === id ? { ...prev, name: fields.name } : prev));
    setChangedPackage({ id, name: fields.name, vendor: fields.vendor });
    setEditing(null);
    rereadLibrary();
  };
  const librarySettled = library.data !== null || library.error !== null;
  const libraryItems = useRef(items);
  libraryItems.current = items;
  // The package that could not be read, until Retry or another list.
  const [unreadPackage, setUnreadPackage] = useState<{ id: string; error: LoadError } | null>(null);
  const packageUnread = unreadPackage !== null && unreadPackage.id === openPackageId;
  // An address that names a package, e.g. after a reload: the row of the list,
  // else read by its id, because the list is one page of the library.
  useEffect(() => {
    if (!openPackageId) {
      setOpenedPackage(null);
      setUnreadPackage(null);
      return undefined;
    }
    if (openedPackage?.id === openPackageId || packageUnread || !librarySettled) return undefined;
    const loaded = libraryItems.current?.find((item) => item.id === openPackageId);
    if (loaded) {
      setOpenedPackage(loaded);
      return undefined;
    }
    let live = true;
    void (async () => {
      try {
        const body = await readBody<{ data?: unknown }>(
          await fetchWithAuth(`/software/catalog/${encodeURIComponent(openPackageId)}`),
        );
        if (!body?.data || typeof body.data !== "object") throw new Error("software package: malformed response");
        if (live) setOpenedPackage(toSoftwareItem(body.data as Record<string, unknown>));
      } catch (err) {
        const failure = loadErrorFromThrown(err);
        // Null: the session ended and the auth redirect takes over.
        if (!live || !failure) return;
        if (!failure.retryable) {
          // The server looks in the organization of the header; the package can be another one's.
          const { organizations: known, currentOrgId } = useOrgStore.getState();
          const organization = failure.kind === "notFound" && known.find((org) => org.id === currentOrgId)?.name;
          showToast({
            type: "warning",
            message: failure.kind === "forbidden"
              ? i18n.t("common:shared.accessDenied.message")
              : organization
                ? i18n.t("policies:software.softwareCatalog.packageGoneInOrganization", { organization })
                : i18n.t("policies:software.softwareCatalog.packageGone"),
          });
          changeCatalog({ packageId: undefined, packageTab: "details" });
          return;
        }
        setUnreadPackage({ id: openPackageId, error: failure });
      }
    })();
    return () => {
      live = false;
    };
  }, [openPackageId, openedPackage?.id, packageUnread, librarySettled, changeCatalog]);
  // A chosen category stays on offer, so that the user can see why the list is empty.
  const categories = useMemo(
    () => Array.from(new Set([...(facts.data?.categories ?? []), ...(category === "all" ? [] : [category])])),
    [facts.data, category],
  );
  const clearFilters = () => {
    setDraft(null);
    changeCatalog({ ...OTHER_LIST, source: undefined, search: "", category: "all" }, { push: true });
  };
  // Built-in EDR readiness: one fetch per present provider (there's one
  // integration per partner), shared by the cards and the detail panel.
  const integrationItems = useMemo(
    () => [...(facts.data?.items ?? []), ...(items ?? []), ...(selectedSoftware ? [selectedSoftware] : [])],
    [facts.data, items, selectedSoftware],
  );
  const builtinProviders = useMemo(
    () =>
      Array.from(
        new Set(
          integrationItems
            .map((i) => i.integrationProvider)
            .filter(isIntegrationProvider),
        ),
      ),
    [integrationItems],
  );
  // The built-in panel offers "connect Huntress" only for a provider known to
  // be absent from the library.
  const integrationsKnown = facts.data !== null && facts.data.total <= facts.data.items.length;
  const s1VersionCount = useMemo(
    () =>
      integrationItems.find((i) => i.integrationProvider === "sentinelone")
        ?.versionCount ?? 0,
    [integrationItems],
  );
  const readinessMap = useEdrReadiness(builtinProviders, { s1VersionCount });
  const handleCreated = (pkg: CreatedPackage) => {
    // The package has its place in the order of the names, often on another
    // page: search for it, so that it is on screen.
    setDraft(null);
    changeCatalog({ ...FIRST_CATALOG_VIEW, pageSize, source: undefined, packageId: undefined, search: pkg.name.trim() }, { push: view.tab === "deployments" });
    rereadLibrary();
    setShowAddModal(false);
  };
  const handleDeletePackage = async (item: SoftwareItem) => {
    try {
      setDeleting(true);
      // Scope the DELETE to the package's own org. fetchWithAuth only auto-injects
      // an orgId when one is actively selected in the org switcher, so a
      // partner/system user in "All organizations" mode would otherwise send no
      // orgId and hit "orgId is required for this scope" (resolveScopedOrgId).
      const deleteUrl = item.orgId
        ? `/software/catalog/${item.id}?orgId=${item.orgId}`
        : `/software/catalog/${item.id}`;
      await runAction({
        request: () => fetchWithAuth(deleteUrl, { method: "DELETE" }),
        errorFallback: i18n.t(
          "policies:software.softwareCatalog.failedToDeletePackage",
        ),
        successMessage: i18n.t("policies:software.softwareCatalog.packageDeleted", { name: item.name }),
      });
      setDeletedIds((prev) => new Set(prev).add(item.id));
      rereadLibrary();
      setConfirmDelete(null);
      if (parseCatalogHash(window.location.hash)?.packageId === item.id) closePackage();
    } catch (err) {
      handleActionError(
        err,
        i18n.t("policies:software.softwareCatalog.failedToDeletePackage"),
      );
    } finally {
      setDeleting(false);
    }
  };
  const handleMakePartnerWide = async (item: SoftwareItem) => {
    const failed = i18n.t("policies:software.softwareCatalog.makePartnerWideFailed");
    try {
      setSharing(true);
      const saved = await runAction<{ data?: { partnerId?: string } }>({
        // The package's own organization, as for its deletion.
        request: () =>
          fetchWithAuth(`/software/catalog/${item.id}/make-partner-wide?orgId=${item.orgId}`, { method: "POST" }),
        errorFallback: failed,
        successMessage: i18n.t("policies:software.softwareCatalog.madePartnerWide", { name: item.name }),
      });
      setOpenedPackage((prev) =>
        prev?.id === item.id ? { ...prev, orgId: undefined, partnerId: saved.data?.partnerId } : prev,
      );
      rereadLibrary();
      setConfirmShare(null);
    } catch (err) {
      handleActionError(err, failed);
      rereadLibrary();
    } finally {
      setSharing(false);
    }
  };
  const tabs: {
    key: "catalog" | "deployments";
    label: string;
    icon: typeof Package;
  }[] = [
    {
      key: "catalog",
      label: i18n.t("policies:software.softwareCatalog.catalogTab"),
      icon: Package,
    },
    {
      key: "deployments",
      label: i18n.t("policies:software.deploymentList.deployments"),
      icon: Rocket,
    },
  ];
  return (
    <div className="space-y-6">
      <div>
        <PageHeader
          title={i18n.t("policies:software.softwareCatalog.softwareLibrary")}
          description={i18n.t(
            "policies:software.softwareCatalog.browseAndDeployApprovedSoftwarePackages",
          )}
          actions={
            <>
              {canWrite && (
              <button
                type="button"
                onClick={() => setShowAddModal(true)}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
              >
                <Plus className="h-4 w-4" />
                {i18n.t("policies:software.softwareCatalog.addPackage")}
              </button>
              )}
              {canDeploy && (
              <button
                type="button"
                onClick={() => openDeploy(undefined)}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
              >
                <Rocket className="h-4 w-4" />
                {i18n.t("policies:software.softwareCatalog.bulkDeploy")}
              </button>
              )}
            </>
          }
        />
        <p
          data-testid="software-library-scope-note"
          className="mt-1 max-w-3xl text-xs text-muted-foreground"
        >
          {i18n.t("policies:software.softwareCatalog.libraryScopeNote")}
        </p>
      </div>

      {/* Catalog | Deployments tab bar (styling per SoftwarePage's tabs). */}
      <div className="flex gap-1 border-b">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            data-testid={`software-tab-${t.key}`}
            onClick={() => selectTab(t.key)}
            className={cn(
              "inline-flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium transition-colors",
              view.tab === t.key
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:border-muted hover:text-foreground",
            )}
          >
            <t.icon className="h-4 w-4" />
            {t.label}
          </button>
        ))}
      </div>

      {view.tab === "deployments" &&
        (view.deploymentId ? (
          <DeploymentProgress
            deploymentId={view.deploymentId}
            orgId={view.orgId}
            canDeploy={canDeploy}
            onBack={() => (view.fleetRequestId ? openFleetRequest(view.fleetRequestId) : backToDeployments())}
          />
        ) : view.fleetRequestId ? (
          <FleetRequestView
            requestId={view.fleetRequestId}
            onBack={backToDeployments}
            onSelectDeployment={(id, orgId) => openDeploymentDetail(id, orgId, view.fleetRequestId)}
          />
        ) : (
          <div className="space-y-6">
            <DeploymentSummaryCards refreshToken={deploymentsChanged} />
            <DeploymentList
              refreshToken={deploymentsChanged}
              onChanged={noteDeploymentsChanged}
              onSelectDeployment={openDeploymentDetail}
              onSelectFleetRequest={openFleetRequest}
              canDeploy={canDeploy}
            />
          </div>
        ))}

      {view.tab === "catalog" && (
      <>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            placeholder={i18n.t(
              "policies:software.softwareCatalog.searchSoftwareVendor",
            )}
            value={query}
            onChange={(event) => setDraft({ text: event.target.value, over: search })}
            aria-label={i18n.t("policies:software.softwareCatalog.searchSoftwareVendor")}
            className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
        </div>
        <FilterSelect
          label={i18n.t("policies:software.softwareCatalog.categoryFilterLabel")}
          value={category}
          onChange={(event) => changeCatalog({ ...OTHER_LIST, category: event.target.value }, { push: true })}
          className="w-full sm:w-56"
        >
          <option value="all">
            {i18n.t("policies:software.softwareCatalog.allCategories")}
          </option>
          {categories.map((item) => (
            <option key={item} value={item}>
              {item.charAt(0).toUpperCase() + item.slice(1)}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label={i18n.t("policies:software.softwareCatalog.sourceFilterLabel")}
          value={sourceFilter ?? "all"}
          onChange={(event) => changeCatalog(
            { ...OTHER_LIST, source: isSourceFilter(event.target.value) ? event.target.value : undefined },
            { push: true },
          )}
          className="w-full sm:w-56"
        >
          <option value="all">
            {i18n.t("policies:software.softwareCatalog.allSources")}
          </option>
          {SOURCE_FILTERS.map((s) => (
            <option key={s} value={s}>
              {i18n.t(/* i18n-dynamic */ SOURCE_LABEL_KEYS[s])}
            </option>
          ))}
        </FilterSelect>
      </div>

      {facts.error && (
        <ErrorState
          size="sm"
          title={i18n.t("policies:software.softwareCatalog.categoriesNotLoaded")}
          onRetry={facts.reload}
          testId="software-library-categories-error"
        />
      )}

      {packageUnread && (
        <LoadErrorState
          size="sm"
          error={unreadPackage.error}
          onRetry={() => setUnreadPackage(null)}
          title={i18n.t("policies:software.softwareCatalog.packageNotLoaded")}
          testId="software-package-error"
        />
      )}

      <StateRegion label={i18n.t("policies:software.softwareCatalog.softwareLibrary")}>
      {library.error ? (
        <ErrorState
          title={i18n.t("policies:software.softwareCatalog.failedToFetchSoftwareCatalog")}
          message={library.error.message}
          onRetry={library.reload}
          testId="software-library-error"
        />
      ) : !items || !library.data ? (
        <LoadingState
          layout="cards"
          rows={6}
          label={i18n.t("policies:software.softwareCatalog.loadingSoftwareCatalog")}
          testId="software-library-loading"
        />
      ) : library.data.total === 0 ? (
        <div className="rounded-lg border bg-card">
          {Object.keys(filters).length > 0 ? (
            <NoMatchState object={i18n.t('common:stateParts.objects.packages')} onClearFilters={clearFilters} testId="software-library-no-match" />
          ) : (
            <EmptyState
              icon={<Package className="h-8 w-8" aria-hidden="true" />}
              title={i18n.t("policies:software.softwareCatalog.noSoftwarePackagesYetAddOneTo")}
              testId="software-library-empty"
            />
          )}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => (
            <div
              key={item.id}
              data-testid={`catalog-card-${item.id}`}
              className="group flex flex-col rounded-lg border bg-card p-5 shadow-xs transition hover:-translate-y-1 hover:shadow-md"
              role="button"
              tabIndex={0}
              onClick={() => openPackage(item)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") openPackage(item);
              }}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  {isBuiltinItem(item) ? (
                    <BuiltinIconTile />
                  ) : (
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-muted">
                      <Package className="h-5 w-5 text-muted-foreground" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">{item.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {item.vendor ||
                        i18n.t(
                          "policies:software.softwareCatalog.unknownVendor",
                        )}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1.5">
                  {/* Partner-wide custom packages (#2135) wear the canonical
                      ownership badge; a built-in wears the Built-in pill
                      instead. Its setup state sits in the footer, beside the
                      Deploy button it explains. */}
                  {!item.orgId && item.partnerId && !isBuiltinItem(item) && (
                    <ScopeBadge
                      orgId={null}
                      partnerId={item.partnerId}
                      isSystem={false}
                    />
                  )}
                  {isBuiltinItem(item) && <BuiltinPill />}
                  {item.category && (
                    <span
                      className={cn(
                        "inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium",
                        categoryStyles[item.category] ??
                          "bg-muted text-muted-foreground",
                      )}
                    >
                      {item.category.charAt(0).toUpperCase() +
                        item.category.slice(1)}
                    </span>
                  )}
                </div>
              </div>

              {item.description && (
                <p className="mt-3 text-xs text-muted-foreground line-clamp-2">
                  {item.description}
                </p>
              )}

              {packageManagerBadges(item).length > 0 && (
                <div
                  data-testid="package-manager-badges"
                  className="mt-3 flex flex-wrap items-center gap-1.5"
                >
                  {packageManagerBadges(item).map((label) => (
                    <span
                      key={label}
                      className="inline-flex items-center rounded-full border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                    >
                      {label}
                    </span>
                  ))}
                </div>
              )}

              {/* Footer pinned to the card's bottom edge so Deploy lines up
                  across a row whatever each card's description length. The
                  left slot says why Deploy is or is not ready: the missing
                  installer when that is the gap, otherwise the setup state. */}
              <div className="mt-auto flex items-center justify-between gap-2 pt-4">
                {needsInstallerUpload(item) ? (
                  <p className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:software.softwareCatalog.uploadInstallerToEnableDeploy",
                    )}
                  </p>
                ) : isIntegrationProvider(item.integrationProvider) ? (
                  <ReadinessPill
                    status={readinessMap[item.integrationProvider].status}
                  />
                ) : (
                  <span />
                )}
                <div className="flex shrink-0 items-center gap-2">
                {editable(item) && !partnerWideBlocked(item) && (
                  <button
                    type="button"
                    aria-label={i18n.t("policies:software.editPackageDialog.editNamed", { name: item.name })}
                    onClick={(event) => {
                      event.stopPropagation();
                      setEditing(item);
                    }}
                    // The card opens the record on Enter and Space.
                    onKeyDown={(event) => event.stopPropagation()}
                    className="inline-flex h-9 items-center justify-center rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted"
                  >
                    {i18n.t("common:actions.edit")}
                  </button>
                )}
                {canDeploy && (
                <button
                  type="button"
                  disabled={needsInstallerUpload(item)}
                  title={
                    needsInstallerUpload(item)
                      ? i18n.t(
                          "policies:software.softwareCatalog.uploadTheSentinelOneInstallerVersionsTabTo",
                        )
                      : item.integrationProvider
                        ? i18n.t(
                            "policies:software.softwareCatalog.deploysToMappedOrganizationsOnly",
                          )
                        : undefined
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    openDeploy(item);
                  }}
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {i18n.t("policies:software.softwareCatalog.deploy")}
                </button>
                )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      </StateRegion>
      {libraryTotal !== null && (libraryTotal > pageSize || page > 1 || pageSize !== LIBRARY_PAGE_SIZE) && (
        <ListPager
          page={page}
          pageSize={pageSize}
          pageSizes={LIBRARY_PAGE_SIZES}
          total={libraryTotal}
          pageRowCount={library.data?.items.length ?? 0}
          busy={library.data === null && !library.error}
          onPageChange={(next) => changeCatalog({ ...OTHER_LIST, page: next })}
          onPageSizeChange={(next) => changeCatalog({ ...OTHER_LIST, pageSize: next })}
          testId="software-library-pager"
        />
      )}

      {/* Built-ins still on offer sit below the partner's own packages, so
          they never push the library down as it grows. */}
      {isPartnerScope && (
        <BuiltinPackagesPanel
          // Its route asks for both.
          canAdd={canWrite && canDeploy}
          providersInCatalog={integrationsKnown ? builtinProviders : undefined}
          onPackagesLoaded={setBuiltinRows}
          onProvisioned={rereadLibrary}
        />
      )}
      </>
      )}

      {/* Detail modal */}
      {selectedSoftware && (
        <Dialog
          open={!!selectedSoftware}
          onClose={() => leaveVersions(closePackage)}
          title={selectedSoftware.name}
          labelledBy="software-detail-title"
          maxWidth="4xl"
          alignTop
          className="flex max-h-[90vh] flex-col"
        >
          {/* Sticky header: identity + tabs + close */}
          <div className="border-b px-6 pt-5">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                {isBuiltinItem(selectedSoftware) ? (
                  <BuiltinIconTile size="lg" />
                ) : (
                  <div className="flex h-12 w-12 items-center justify-center rounded-md bg-muted">
                    <Package className="h-6 w-6 text-muted-foreground" />
                  </div>
                )}
                <div>
                  <h2
                    id="software-detail-title"
                    className="text-lg font-semibold"
                  >
                    {selectedSoftware.name}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {selectedSoftware.vendor ||
                      i18n.t("policies:software.softwareCatalog.unknownVendor")}
                  </p>
                </div>
                {selectedSoftware.category && (
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium",
                      categoryStyles[selectedSoftware.category] ??
                        "bg-muted text-muted-foreground",
                    )}
                  >
                    {selectedSoftware.category.charAt(0).toUpperCase() +
                      selectedSoftware.category.slice(1)}
                  </span>
                )}
                {!selectedSoftware.orgId &&
                  selectedSoftware.partnerId &&
                  !isBuiltinItem(selectedSoftware) && (
                    <ScopeBadge
                      orgId={null}
                      partnerId={selectedSoftware.partnerId}
                      isSystem={false}
                    />
                  )}
                {isBuiltinItem(selectedSoftware) && (
                  <BuiltinPill testId="builtin-detail-pill" />
                )}
              </div>
              <button
                type="button"
                onClick={() => leaveVersions(closePackage)}
                aria-label={i18n.t("common:actions.close")}
                className="inline-flex h-9 w-9 items-center justify-center rounded-md border bg-background hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 flex items-center gap-1">
              <button
                type="button"
                onClick={() => leaveVersions(() => changeCatalog({ packageTab: "details" }))}
                className={cn(
                  "px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors",
                  packageTab === "details"
                    ? "border-primary text-primary"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {i18n.t("policies:software.softwareCatalog.details")}
              </button>
              <button
                type="button"
                onClick={() => changeCatalog({ packageTab: "versions" })}
                className={cn(
                  "px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors",
                  packageTab === "versions"
                    ? "border-primary text-primary"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {i18n.t("policies:software.softwareCatalog.versions")}
              </button>
            </div>
          </div>

          {/* Scrollable body */}
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            {packageTab === "details" &&
              (isIntegrationProvider(selectedSoftware.integrationProvider) ? (
                <BuiltinPackageDetail
                  provider={selectedSoftware.integrationProvider}
                  readiness={readinessMap[selectedSoftware.integrationProvider]}
                  onDeploy={canDeploy ? () => {
                    closePackage();
                    openDeploy(selectedSoftware);
                  } : undefined}
                />
              ) : selectedSoftware.builtinPackageKey ? (
                <KeyedBuiltinDetail
                  row={builtinRows.find(
                    (row) => row.key === selectedSoftware.builtinPackageKey,
                  )}
                  onDeploy={canDeploy ? () => {
                    closePackage();
                    openDeploy(selectedSoftware);
                  } : undefined}
                />
              ) : (
                <div>
                  {selectedSoftware.description && (
                    <div className="rounded-md border bg-muted/30 p-4 text-sm text-muted-foreground">
                      {selectedSoftware.description}
                    </div>
                  )}
                  {isWebAddress(selectedSoftware.websiteUrl) && (
                    <a
                      href={selectedSoftware.websiteUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      data-testid="package-website"
                      className="mt-3 inline-block break-all text-sm text-primary hover:underline"
                    >
                      {selectedSoftware.websiteUrl}
                    </a>
                  )}
                  {editable(selectedSoftware) && partnerWideBlocked(selectedSoftware) && (
                    <p className="mt-3 text-xs text-muted-foreground" data-testid="package-edit-blocked">
                      {i18n.t("policies:software.softwareVersionManager.partnerWideRequiresFullAccess")}
                    </p>
                  )}
                  <div className="mt-5 flex flex-wrap items-center gap-2">
                    {editable(selectedSoftware) && !partnerWideBlocked(selectedSoftware) && (
                      <button
                        type="button"
                        onClick={() => setEditing(selectedSoftware)}
                        data-testid="package-edit"
                        className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
                      >
                        <Pencil className="h-4 w-4" />
                        {i18n.t("common:actions.edit")}
                      </button>
                    )}
                    {editable(selectedSoftware) && selectedSoftware.orgId && canManagePartnerWide === true && (
                      <button
                        type="button"
                        onClick={() => setConfirmShare(selectedSoftware)}
                        data-testid="package-make-partner-wide"
                        className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted"
                      >
                        {i18n.t("policies:software.softwareCatalog.makePartnerWide")}
                      </button>
                    )}
                    {canWrite && (
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(selectedSoftware)}
                      className="inline-flex h-10 items-center justify-center gap-2 rounded-md border border-destructive/40 bg-background px-4 text-sm font-medium text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 className="h-4 w-4" />
                      {i18n.t("common:actions.delete")}
                    </button>
                    )}
                    {canDeploy && (
                    <button
                      type="button"
                      onClick={() => {
                        closePackage();
                        openDeploy(selectedSoftware);
                      }}
                      className="ml-auto inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                    >
                      {i18n.t("policies:software.softwareCatalog.deploy2")}
                    </button>
                    )}
                  </div>
                </div>
              ))}

            {packageTab === "versions" && (
              <SoftwareVersionManager
                key={selectedSoftware.id}
                catalogId={selectedSoftware.id}
                embedded
                builtinReadOnly={Boolean(selectedSoftware.builtinPackageKey)}
                canWrite={canWrite}
                canDeploy={canDeploy}
                packageName={selectedSoftware.name}
                ownerScope={selectedSoftware.orgId ? "organization" : "partner"}
                canManagePartnerWide={canManagePartnerWide}
                integrationProvider={selectedSoftware.integrationProvider}
                packageManagers={packageManagersOf(selectedSoftware)}
                onBusyChange={setVersionsBusy}
              />
            )}
          </div>
        </Dialog>
      )}

      {askedToLeave && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={() => setAskedToLeave(null)}
          onConfirm={() => {
            setAskedToLeave(null);
            askedToLeave.leave();
          }}
          title={i18n.t("policies:software.softwareVersionManager.leaveQuestion")}
          message={i18n.t("policies:software.softwareVersionManager.leaveMeaning")}
          confirmLabel={i18n.t("policies:software.softwareVersionManager.leave")}
          cancelLabel={i18n.t("policies:software.softwareVersionManager.stay")}
          confirmTestId="versions-leave-confirm"
          dialogTestId="versions-leave"
        />
      )}

      {confirmShare && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={() => {
            if (!sharing) setConfirmShare(null);
          }}
          onConfirm={() => void handleMakePartnerWide(confirmShare)}
          isLoading={sharing}
          title={i18n.t("policies:software.softwareCatalog.makePartnerWide")}
          message={i18n.t("policies:software.softwareCatalog.makePartnerWideMeaning", {
            name: confirmShare.name,
          })}
          confirmLabel={i18n.t("policies:software.softwareCatalog.makePartnerWide")}
          confirmTestId="package-make-partner-wide-confirm"
          dialogTestId="package-make-partner-wide-dialog"
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          open
          onClose={() => {
            if (!deleting) setConfirmDelete(null);
          }}
          onConfirm={() => void handleDeletePackage(confirmDelete)}
          isLoading={deleting}
          title={i18n.t("policies:software.softwareCatalog.deletePackage")}
          message={i18n.t("policies:software.softwareCatalog.deletePackageMeaning", {
            name: confirmDelete.name,
          })}
          confirmLabel={i18n.t("common:actions.delete")}
          confirmTestId="package-delete-confirm"
          dialogTestId="package-delete"
        />
      )}

      <AddPackageModal
        open={showAddModal}
        onClose={() => setShowAddModal(false)}
        onCreated={handleCreated}
      />

      <EditPackageDialog
        item={editing}
        categories={categories}
        onClose={() => setEditing(null)}
        onSaved={handleEdited}
        onStale={rereadLibrary}
      />

      {showDeployWizard && !deployRefused && (
        <Dialog
          open={showDeployWizard}
          onClose={requestCloseWizard}
          title={i18n.t("policies:software.softwareCatalog.softwareDeployment")}
          labelledBy="deploy-wizard-title"
          maxWidth="5xl"
          alignTop
          className="flex max-h-[90vh] flex-col"
        >
          <div className="flex items-center justify-between border-b px-6 py-4">
            <h2 id="deploy-wizard-title" className="text-lg font-semibold">
              {deployPackage
                ? i18n.t("policies:software.softwareCatalog.deploySoftware")
                : i18n.t(
                    "policies:software.softwareCatalog.bulkSoftwareDeployment",
                  )}
            </h2>
            <button
              type="button"
              onClick={requestCloseWizard}
              disabled={wizardCreating}
              aria-label={i18n.t("common:actions.close")}
              className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
            <DeploymentWizard
              initialCatalogId={deployPackage?.id}
              initialCatalogName={deployPackage?.name}
              initialCatalogOrgId={deployPackage?.orgId}
              initialDeviceIds={deployDeviceIds}
              changedPackage={changedPackage}
              onViewDeployment={handleViewDeployment}
              onViewFleetRequest={handleViewFleetRequest}
              onOrganizationChosen={rereadLibrary}
              onUnfinishedChange={setWizardUnfinished}
              onCreatingChange={setWizardCreating}
            />
          </div>
        </Dialog>
      )}
      {discardWizardDialog}
      {matchingDeploy && deployAction && (
        <MatchingConfirmDialog
          action={deployAction}
          resolution={matchingDeploy}
          onClose={() => setMatchingDeploy(null)}
          onConfirm={() => {
            const ids = matchingDeploy.eligibleIds;
            setMatchingDeploy(null);
            openDeployForDevices(ids);
          }}
          testId="software-deploy-matching"
        />
      )}
    </div>
  );
}
