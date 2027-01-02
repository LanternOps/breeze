import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle,
  XCircle,
  ChevronRight,
  Loader2,
  Search,
  Server,
  CalendarClock,
  ClipboardList,
} from "lucide-react";
import { asList } from '@/lib/asList';
import { cn } from "@/lib/utils";
import { fetchWithAuth } from "../../stores/auth";
import { runAction, ActionError } from "../../lib/runAction";
import { showToast } from "../shared/Toast";
import {
  ErrorState,
  LoadErrorState,
  LoadingState,
  NoMatchState,
  StateRegion,
  loadErrorFromStatus,
  loadErrorFromThrown,
  type LoadError,
} from "../shared/states";
import ProgressBar from "../shared/ProgressBar";
import { ERROR_CODES, type DeploymentTargetConfig } from "@breeze/shared";
import { DeviceTargetSelector } from "../filters/DeviceTargetSelector";
import { targetFilterError } from "../filters/targetFilterCompleteness";
import { useDeviceOptions } from "../../hooks/useDeviceOptions";
import { ScopeBadge } from "../shared/ScopeBadge";
import { useOrgScope } from "../../hooks/useOrgScope";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { randomUuid } from "../../lib/randomUuid";
import {
  createFleetRequest,
  previewFleetRequest,
  FleetRequestError,
  type FleetCreateResult,
  type FleetNotCreatedBody,
  type FleetOrgOutcome,
  type FleetRequestBody,
} from "../../lib/api/softwareDeploymentRequests";
import { useFleetDeploymentMode } from "./fleetDeployment/useFleetDeploymentMode";
import FleetDeploymentReview, { type FleetPreviewState } from "./fleetDeployment/FleetDeploymentReview";
import FleetDeploymentOutcome from "./fleetDeployment/FleetDeploymentOutcome";
import { fleetErrorMessage, MAX_FLEET_DEPLOYMENT_DEVICES } from "./fleetDeployment/fleetErrorMessage";
import { ChosenDevices } from "./deploymentWizard/ChosenDevices";
import { DeploymentDevicePicker, ticksNotAdded, withoutPickerHash } from "./deploymentWizard/DeploymentDevicePicker";
import { useTargetDeviceCount } from "./deploymentWizard/useTargetDeviceCount";
import { useDeploymentWindows, windowIsOver } from "./deploymentWizard/useDeploymentWindows";
import { MaintenanceWindowSelect, MaintenanceWindowStatus } from "./deploymentWizard/MaintenanceWindowPicker";
import { TargetDeviceCountLine } from "./deploymentWizard/TargetDeviceCountLine";
import { AskedPackageNotice, type AskedPackageProblem } from "./deploymentWizard/AskedPackageNotice";
import { ChosenTargets, type ChosenTarget } from "./deploymentWizard/ChosenTargets";
import { readAskedPackage } from "./deploymentWizard/readAskedPackage";
import { readPackageOptions, totalOf, type SoftwareOption } from "./deploymentWizard/packageOptions";
import { PACKAGE_PAGE_SIZE, usePackagePage } from "./deploymentWizard/usePackagePage";
import OrganizationStep from "./deploymentWizard/OrganizationStep";
import { useDeploymentsScope } from "./useDeploymentsScope";
import { OrgLoadFailedState } from "../shared/OrgLoadFailedState";
import { ListPager } from "../shared/list/ListPager";
import type { ListToolbarSelection } from "../shared/list/ObjectList";
import { useOrgStore } from "../../stores/orgStore";
import { replaceUrl } from "../../lib/replaceUrl";
type WizardStep = "software" | "targets" | "configure" | "review";
const defaultVersionIdOf = (item: SoftwareOption | undefined) =>
  (item?.versions.find((version) => version.isLatest) ?? item?.versions[0])?.id ?? "";
/** A fleet deployment takes only the packages of the partner itself (#13183). */
const canBeChosen = (item: SoftwareOption, fleetActive: boolean) =>
  isDeployableSoftware(item) && !(fleetActive && item.orgId !== null);
/**
 * The package the wizard starts with. Opened from a package it is that one or
 * none: another package never takes its place. Opened from none it is the first
 * one that can be deployed.
 */
function startingPackage(
  options: SoftwareOption[],
  askedForId: string | undefined,
  fleetActive: boolean,
): SoftwareOption | undefined {
  return options.find(
    (item) => (!askedForId || item.id === askedForId) && canBeChosen(item, fleetActive),
  );
}
/** Platform buckets the API can serve an install method for. */
type MethodPlatform = "windows" | "macos";
/** Map a device's `osType` onto the install-method platform axis. */
function methodPlatformForOs(osType: string | undefined): MethodPlatform | null {
  const normalized = (osType ?? "").toLowerCase();
  if (normalized.includes("win")) return "windows";
  if (normalized.includes("mac") || normalized.includes("darwin"))
    return "macos";
  return null;
}
/** Human label for the OS-coverage callout ("3 selected Linux devices …"). */
function osLabel(osType: string | undefined): string {
  const platform = methodPlatformForOs(osType);
  if (platform === "windows")
    return i18n.t("policies:software.deploymentWizard.osWindows");
  if (platform === "macos")
    return i18n.t("policies:software.deploymentWizard.osMacos");
  if ((osType ?? "").toLowerCase().includes("linux"))
    return i18n.t("policies:software.deploymentWizard.osLinux");
  return i18n.t("policies:software.deploymentWizard.osUnknown");
}
/** Manager name for a method kind — product names, deliberately untranslated. */
export function methodKindLabel(kind: string): string {
  if (kind === "winget") return "winget";
  if (kind === "homebrew_cask") return "brew cask";
  if (kind === "homebrew_formula") return "brew formula";
  return kind;
}
const enabledMethodsOf = (item: SoftwareOption | undefined) =>
  item?.installMethods.filter((method) => method.enabled) ?? [];
/**
 * A catalog item is deployable when it has an uploaded version OR at least one
 * enabled package-manager method (winget/Homebrew items ship zero versions).
 */
export function isDeployableSoftware(item: SoftwareOption): boolean {
  return !item.readFailed && (item.versions.length > 0 || enabledMethodsOf(item).length > 0);
}
/**
 * Manager path = the item has no uploaded version to deploy, so the install is
 * delegated to winget/Homebrew. An item carrying BOTH keeps the version path
 * (the API accepts exactly one of softwareVersionId / catalogId).
 */
export function usesManagerPath(item: SoftwareOption | undefined): boolean {
  if (!item || item.readFailed) return false;
  return item.versions.length === 0 && enabledMethodsOf(item).length > 0;
}
/**
 * A deploy POST returns HTTP 200 even when the server fails the deployment up front
 * (built-in EDR packages: target org unmapped / integration disconnected). runAction's
 * isApiFailure does NOT treat a `{ status: 'failed' }` body as a failure, so callers
 * must check explicitly. Returns the user-facing message, or null on success.
 */
export function extractDeployFailure(
  result:
    | {
        status?: string;
        message?: string;
        [key: string]: unknown;
      }
    | null
    | undefined,
): string | null {
  if (result?.status === "failed") return result.message ?? i18n.t("policies:software.deploymentWizard.deploymentFailed");
  return null;
}
/** A chosen start time that is not ahead any more; the server refuses it. */
const isPast = (localTime: string) => localTime !== "" && new Date(localTime).getTime() <= Date.now();
const createSteps = (): {
  id: WizardStep;
  label: string;
  icon: typeof CheckCircle;
}[] => [
  {
    id: "software",
    label: i18n.t("policies:software.deploymentWizard.selectSoftware"),
    icon: CheckCircle,
  },
  {
    id: "targets",
    label: i18n.t("policies:software.deploymentWizard.selectTargets"),
    icon: CheckCircle,
  },
  {
    id: "configure",
    label: i18n.t("policies:software.deploymentWizard.configure"),
    icon: CheckCircle,
  },
  {
    id: "review",
    label: i18n.t("policies:software.deploymentWizard.review"),
    icon: CheckCircle,
  },
];
/** Positions in createSteps(). */
const TARGETS_STEP_INDEX = 1;
const CONFIGURE_STEP_INDEX = 2;
const createScheduleOptions = () => [
  {
    id: "immediate",
    label: i18n.t("policies:software.deploymentWizard.deployImmediately"),
    description: i18n.t(
      "policies:software.deploymentWizard.startsWhenCreated",
    ),
  },
  {
    id: "scheduled",
    label: i18n.t("policies:software.deploymentWizard.scheduleForLater"),
    description: i18n.t(
      "policies:software.deploymentWizard.pickASpecificDateAndTime",
    ),
  },
  {
    id: "maintenance",
    label: i18n.t("policies:software.deploymentWizard.maintenanceWindow"),
    description: i18n.t(
      "policies:software.deploymentWizard.startsWhenWindowOpens",
    ),
  },
];
function getSelectedTargetSummary(
  targetMode: "tree" | "advanced",
  selectedDevices: Set<string>,
  targetConfig: DeploymentTargetConfig,
): {
  headline: string;
  detail: string;
  progressTotal?: number;
} {
  if (targetMode === "tree") {
    const count = selectedDevices.size;
    return {
      headline: i18n.t("policies:software.deploymentWizard.deviceCount", {
        count,
      }),
      detail: i18n.t(
        "policies:software.deploymentWizard.selectedInDeviceList",
      ),
      progressTotal: count,
    };
  }
  if (targetConfig.type === "all") {
    return {
      headline: i18n.t("policies:software.deploymentWizard.allDevices"),
      detail: i18n.t(
        "policies:software.deploymentWizard.deviceMembershipIsResolvedWhenTheDeployment",
      ),
    };
  }
  if (targetConfig.type === "groups") {
    const count = targetConfig.groupIds?.length ?? 0;
    return {
      headline: i18n.t("policies:software.deploymentWizard.groupCount", { count }),
      detail: i18n.t(
        "policies:software.deploymentWizard.deviceMembershipIsResolvedWhenTheDeployment",
      ),
    };
  }
  if (targetConfig.type === "filter") {
    return {
      headline: i18n.t("policies:software.deploymentWizard.dynamicFilter"),
      detail: i18n.t(
        "policies:software.deploymentWizard.deviceMembershipIsResolvedWhenTheDeployment",
      ),
    };
  }
  const count = targetConfig.deviceIds?.length ?? 0;
  return {
    headline: i18n.t("policies:software.deploymentWizard.deviceCount", { count }),
    detail: i18n.t(
      "policies:software.deploymentWizard.selectedDirectlyInAdvancedTargeting",
    ),
    progressTotal: count,
  };
}
interface DeploymentWizardProps {
  /** When launched from a specific package's Deploy button, preselect it. */
  initialCatalogId?: string;
  /** The organization that owns that package; unset for one that is shared. */
  initialCatalogOrgId?: string;
  /** Its name, to say which package was asked for when it cannot be read. */
  initialCatalogName?: string;
  /**
   * Devices to pre-check on the targets step (#2866) — carried over from a
   * device-list bulk selection via the `/software#deploy=<id>,...` hash. The
   * user still picks the package first; these seed both the hierarchy-tree
   * selection and the advanced manual selection so the create payload includes
   * them whichever mode is active.
   */
  initialDeviceIds?: string[];
  /** A package that was edited while the wizard is open: its new name and vendor. */
  changedPackage?: { id: string; name: string; vendor: string };
  /**
   * Invoked when the user clicks "View deployment" on the success card. Hosts
   * that embed the wizard (SoftwareCatalog's modal) close the modal and switch
   * to the Deployments tab; without a handler the wizard falls back to a full
   * navigation to /software#deployment=<id>.
   */
  onViewDeployment?: (id: string) => void;
  /** Invoked when the user opens a fleet request from its result (#13183); without a handler the wizard navigates to /software#fleet-request=<id>. */
  onViewFleetRequest?: (requestId: string) => void;
  /** Invoked after the wizard moved the header to the organization chosen in it: the page around it was read for all of them. */
  onOrganizationChosen?: () => void;
  /** Whether closing now loses a deployment that was begun and not created. */
  onUnfinishedChange?: (unfinished: boolean) => void;
  /** Whether the request that creates it is on its way: closing now would not stop it. */
  onCreatingChange?: (creating: boolean) => void;
}

/** The 200 body of a fleet create that made nothing, or a 201 body: both carry the per-organization outcomes. */
function parseFleetResult(data: unknown): FleetCreateResult {
  const body = (data ?? {}) as Partial<FleetCreateResult>;
  if (!Array.isArray(body.organizations)) throw new Error("fleet request: malformed response");
  return {
    requestId: String(body.requestId ?? ""),
    warnings: Array.isArray(body.warnings) ? body.warnings.filter((w): w is string => typeof w === "string") : [],
    organizations: body.organizations,
  };
}
const LEFT_OUT_CLASS =
  "mb-4 rounded-md border border-amber-400/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-400";
/** A deployment goes to one organization: without one, and outside fleet mode, that is asked before the first step. */
export default function DeploymentWizard({ onOrganizationChosen, initialCatalogOrgId, ...props }: DeploymentWizardProps = {}) {
  const { t } = useTranslation("policies");
  const { status } = useDeploymentsScope();
  const fleetMode = useFleetDeploymentMode();
  // Fleet mode takes partner-wide groups only: it would drop the chosen devices.
  const devicesChosen = Boolean(props.initialDeviceIds?.length);
  const fleet = devicesChosen ? { active: false, pending: false } : fleetMode;
  if (!fleet.active && status === "failed") return <OrgLoadFailedState />;
  if (!fleet.active && status === "needsOrg") {
    return fleet.pending
      ? <LoadingState layout="rows" label={t("software.deploymentWizard.loadingDeploymentOptions")} testId="deployment-mode-loading" />
      : (
        <OrganizationStep
          devicesChosen={devicesChosen}
          ownedPackage={initialCatalogOrgId ? { name: props.initialCatalogName ?? "", orgId: initialCatalogOrgId } : undefined}
          onChosen={onOrganizationChosen}
        />
      );
  }
  return <DeploymentWizardSteps {...props} fleetActive={fleet.active} />;
}
function DeploymentWizardSteps({
  initialCatalogId,
  initialCatalogName,
  changedPackage,
  initialDeviceIds,
  onViewDeployment,
  onViewFleetRequest,
  onUnfinishedChange,
  onCreatingChange,
  fleetActive,
}: Omit<DeploymentWizardProps, "onOrganizationChosen" | "initialCatalogOrgId"> & {
  /** Fleet mode (#13183): a full-access partner user on "All organizations" deploys one partner-owned package to
   *  partner-wide groups. Picking one organization in the header turns it off again, and so do chosen devices. */
  fleetActive: boolean;
}) {
  useTranslation("policies");
  const steps = createSteps();
  const scheduleOptions = createScheduleOptions();
  const [activeStepIndex, setActiveStepIndex] = useState(0);
  // The deployment silently inherits the header's customer context (fetchWithAuth
  // injects ?orgId= and the API stamps the deployment's org from it), so state
  // that context explicitly instead of leaving the user to infer it.
  const orgScope = useOrgScope();
  const { eligible: mayDeployToAll } = useFleetDeploymentMode();
  const [fleetGroupIds, setFleetGroupIds] = useState<string[]>([]);
  const [fleetPreview, setFleetPreview] = useState<FleetPreviewState>({ status: "loading" });
  const [fleetPreviewAttempt, setFleetPreviewAttempt] = useState(0);
  const [fleetOutcome, setFleetOutcome] = useState<{
    organizations: FleetOrgOutcome[];
    warnings: string[];
    requestId: string;
  } | null>(null);
  // One request id per distinct request: a resend of the same one is safe (the
  // server creates only what is missing), a changed request needs a new one.
  const fleetRequestRef = useRef<{ id: string; key: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // Why the catalog could not be read; `error` is a refused deployment.
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [deploying, setDeploying] = useState(false);
  const [deploymentComplete, setDeploymentComplete] = useState(false);
  const [deploymentId, setDeploymentId] = useState<string>("");
  /** Why the deployment that was recorded failed at once (#16058); null when it was queued. */
  const [recordedFailure, setRecordedFailure] = useState<string | null>(null);
  // >1 when a mixed Windows+macOS deploy was split by the API into one
  // deployment per platform (POST /software/deployments always returns a
  // `deployments` array; length is 1 for the common, unsplit case).
  const [deploymentCount, setDeploymentCount] = useState(1);
  const [query, setQuery] = useState("");
  const [readOptions, setSoftwareOptions] = useState<SoftwareOption[]>([]);
  // Packages of the whole library, not only of the page read; null when the server did not say.
  const [libraryTotal, setLibraryTotal] = useState<number | null>(null);
  const packagePage = usePackagePage(query, libraryTotal);
  // Laid over whatever was read: a list asked for before the change can answer after it.
  const withChange = useCallback((items: SoftwareOption[]) => {
    if (!changedPackage) return items;
    const { id, name, vendor } = changedPackage;
    return items.map((item) => (item.id === id ? { ...item, name, vendor } : item));
  }, [changedPackage]);
  const softwareOptions = useMemo(() => withChange(readOptions), [withChange, readOptions]);
  const [selectedSoftwareId, setSelectedSoftwareId] = useState<string>("");
  const selectedSoftwareIdRef = useRef(selectedSoftwareId);
  selectedSoftwareIdRef.current = selectedSoftwareId;
  const selectedSoftwareNameRef = useRef("");
  // The person picked a package, or accepted the preselected one with Next:
  // from then on none is chosen for them.
  const pickedByPersonRef = useRef(false);
  // A package that person had chosen and that can no longer be deployed.
  const [takenOutPackage, setTakenOutPackage] = useState<{
    id: string;
    name: string;
    problem: "notFound" | "unread" | "oneOrganization";
  } | null>(null);
  const takenOutPackageRef = useRef(takenOutPackage);
  takenOutPackageRef.current = takenOutPackage;
  // Why the package the wizard was opened from is not among the rows that were read.
  const [askedPackageMissing, setAskedPackageMissing] = useState<"notFound" | "unread" | null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState<string>("");
  // Package-manager deploys pin either the manager's latest, or an exact
  // version (winget only — Homebrew cannot install a specific version).
  const [versionMode, setVersionMode] = useState<"latest" | "exact">("latest");
  const [requestedVersion, setRequestedVersion] = useState("");
  // deviceId → osType, used by the manager OS-coverage callout on the targets
  // step (the target tree only carries ids/names).
  // Seeded from a device-list bulk selection (#2866) so the targets step shows
  // the carried-over devices pre-checked in the default tree mode.
  const [selectedDevices, setSelectedDevices] = useState<Set<string>>(
    () => new Set(initialDeviceIds ?? []),
  );
  const [scheduleType, setScheduleType] = useState<
    "immediate" | "scheduled" | "maintenance"
  >("immediate");
  const [scheduledAt, setScheduledAt] = useState("");
  const [maintenanceWindowId, setMaintenanceWindowId] = useState("");
  // When true, the agent installs even if the package's detection rule already
  // matches (i.e. bypasses skip-if-already-installed). Default off (#2022).
  const [forceReinstall, setForceReinstall] = useState(false);
  const [targetMode, setTargetMode] = useState<"tree" | "advanced">("tree");
  // The kind of target in Advanced, with its groups or filter. The chosen devices
  // are not kept here: both modes read and change the one set above.
  const [advancedTarget, setAdvancedTarget] = useState<DeploymentTargetConfig>({ type: "devices" });
  const targetConfig = useMemo<DeploymentTargetConfig>(
    () => ({ ...advancedTarget, deviceIds: Array.from(selectedDevices) }),
    [advancedTarget, selectedDevices],
  );
  const [advancedTargetsReady, setAdvancedTargetsReady] = useState(false);
  // The names of the chosen devices; the list to choose from reads its own rows.
  const deviceOptions = useDeviceOptions({
    limit: 1,
    excludeStatus: "quarantined",
    orgId: orgScope.scope === "org" ? orgScope.orgId : undefined,
    includeIds: Array.from(selectedDevices),
  });
  // Chosen devices that are quarantined are taken out once they were read by
  // their ids (#14388): the list leaves such devices out, but one can be chosen
  // elsewhere, or quarantined after the list was read. One line says how many
  // were left out. The same goes for those that the settled read does not name:
  // of another organization, or gone. The server would leave them out without a
  // word.
  const [leftOutDeviceIds, setLeftOutDeviceIds] = useState<ReadonlySet<string>>(() => new Set());
  const [notFoundDeviceIds, setNotFoundDeviceIds] = useState<ReadonlySet<string>>(() => new Set());
  // The devices the running read asks for: only those are judged by its answer.
  const askedDevices = useRef<ReadonlySet<string>>(selectedDevices);
  useEffect(() => {
    if (deviceOptions.state === "loading" || deviceOptions.state === "stale") askedDevices.current = selectedDevices;
    const quarantined = deviceOptions.options
      .filter((option) => option.status === "quarantined" && selectedDevices.has(option.id))
      .map((option) => option.id);
    const named = new Set(deviceOptions.options.map((option) => option.id));
    // "truncated": the read is over, and an id it asked for is still without a name.
    const notFound =
      deviceOptions.state === "truncated"
        ? [...selectedDevices].filter((id) => askedDevices.current.has(id) && !named.has(id))
        : [];
    if (quarantined.length === 0 && notFound.length === 0) return;
    if (notFound.length > 0) setNotFoundDeviceIds((current) => new Set([...current, ...notFound]));
    setLeftOutDeviceIds((current) =>
      quarantined.every((id) => current.has(id)) ? current : new Set([...current, ...quarantined]),
    );
    const drop = new Set([...quarantined, ...notFound]);
    setSelectedDevices((current) =>
      [...current].some((id) => drop.has(id))
        ? new Set([...current].filter((id) => !drop.has(id)))
        : current,
    );
  }, [deviceOptions.options, deviceOptions.state, selectedDevices]);
  // Outside one organization in the header the steps are drawn only when there is a single one.
  const onlyOrgId = useOrgStore((state) => (state.organizations.length === 1 ? state.organizations[0]!.id : null));
  const targetOrgId = orgScope.scope === "org" ? orgScope.orgId : onlyOrgId;
  // Devices and groups belong to one organization: moved to another one, none of them stays chosen.
  const targetOrgIdRef = useRef(targetOrgId);
  targetOrgIdRef.current = targetOrgId;
  const chosenIn = useRef(targetOrgId);
  useEffect(() => {
    if (!targetOrgId || chosenIn.current === targetOrgId) return;
    const moved = chosenIn.current !== null;
    chosenIn.current = targetOrgId;
    if (!moved || deploymentComplete) return;
    setSelectedDevices(new Set());
    setAdvancedTarget({ type: "devices" });
    setLeftOutDeviceIds(new Set());
    setNotFoundDeviceIds(new Set());
    setActiveStepIndex((step) => Math.min(step, TARGETS_STEP_INDEX));
  }, [targetOrgId, deploymentComplete]);
  // The list's filter stays in the address between the steps and goes with the
  // wizard. One that Back brought into the address is not for this deployment.
  useEffect(() => {
    const { pathname } = window.location;
    const clear = () => {
      const { pathname: now, search, hash } = window.location;
      const left = withoutPickerHash(hash);
      if (now === pathname && left !== hash) replaceUrl(now + search + left);
    };
    clear();
    return clear;
  }, []);
  // Ticked in the list, and not added to the deployment.
  const [ticked, setTicked] = useState<ListToolbarSelection | null>(null);
  const hasTicks = ticked !== null && (ticked.mode === "matching" || ticked.rowIds.length > 0);
  const notAdded = targetMode === "tree" ? ticksNotAdded(ticked, selectedDevices) : 0;
  const [notAddedAsked, setNotAddedAsked] = useState(false);
  // Begun: a step was finished, or a version typed. A created deployment is no longer lost by closing.
  const [begun, setBegun] = useState(false);
  // A request to several organizations that made nothing can still be sent again.
  const fleetMadeSome = Boolean(fleetOutcome?.organizations.some((org) => org.outcome !== "not_created"));
  const unfinished = (begun || requestedVersion.trim() !== "") && !deploymentComplete && !fleetMadeSome;
  const onUnfinishedChangeRef = useRef(onUnfinishedChange);
  onUnfinishedChangeRef.current = onUnfinishedChange;
  useEffect(() => onUnfinishedChangeRef.current?.(unfinished), [unfinished]);
  const onCreatingChangeRef = useRef(onCreatingChange);
  onCreatingChangeRef.current = onCreatingChange;
  useEffect(() => onCreatingChangeRef.current?.(deploying), [deploying]);
  useEffect(() => () => {
    onUnfinishedChangeRef.current?.(false);
    onCreatingChangeRef.current?.(false);
  }, []);
  const deviceOsById = useMemo(
    () => new Map(deviceOptions.options.map((device) => [device.id, device.osType])),
    [deviceOptions.options],
  );
  // Only the newest read counts: an older one that answers late changes nothing.
  const catalogReadRef = useRef(0);
  const fetchData = useCallback(async () => {
    const read = ++catalogReadRef.current;
    const outdated = () => read !== catalogReadRef.current;
    let redirecting = false;
    try {
      setLoading(true);
      setError(undefined);
      setLoadError(null);
      const catalogResponse = await fetchWithAuth("/software/catalog");
      let normalizedCatalog: SoftwareOption[] = [];
      let keptMissing: "notFound" | "unread" | null = null;
      if (!catalogResponse.ok) {
        const failure = loadErrorFromStatus(catalogResponse.status, await catalogResponse.json().catch(() => null));
        if (outdated()) return;
        setLoadError(failure);
        // An ended session: the auth redirect takes over, so keep the spinner.
        if (!failure) redirecting = true;
        return;
      } else {
        const catalogPayload = await catalogResponse.json();
        const rawCatalog =
          asList(catalogPayload, 'catalog');
        const catalogRows: unknown[] = Array.isArray(rawCatalog) ? [...rawCatalog] : [];
        // The list is one page, so the package the wizard was opened from can be
        // missing from it: read that one by its own id.
        let missing: "notFound" | "unread" | null = null;
        if (
          initialCatalogId &&
          !catalogRows.some((row) => (row as Record<string, unknown>).id === initialCatalogId)
        ) {
          const asked = await readAskedPackage(initialCatalogId);
          if (outdated()) return;
          if (asked.status === "sessionEnded") {
            redirecting = true;
            return;
          }
          if (asked.status === "found") catalogRows.unshift(asked.row);
          else missing = asked.status;
        }
        // The same goes for the package the person chose, and for one that was
        // taken out only because it could not be read: Retry brings it back.
        const lost = takenOutPackageRef.current;
        const keepId = pickedByPersonRef.current
          ? selectedSoftwareIdRef.current || (lost?.problem === "unread" ? lost.id : "")
          : "";
        if (keepId && !catalogRows.some((row) => (row as Record<string, unknown>).id === keepId)) {
          if (keepId === initialCatalogId) keptMissing = missing;
          else {
            const kept = await readAskedPackage(keepId);
            if (outdated()) return;
            if (kept.status === "sessionEnded") {
              redirecting = true;
              return;
            }
            if (kept.status === "found") catalogRows.unshift(kept.row);
            else keptMissing = kept.status;
          }
        }
        normalizedCatalog = await readPackageOptions(catalogRows);
        if (outdated()) return;
        setLibraryTotal(totalOf(catalogPayload));
        setSoftwareOptions(normalizedCatalog);
        setAskedPackageMissing(missing);
      }
      // A repeated read keeps the package the user chose, unless it is gone.
      const chosenId = selectedSoftwareIdRef.current;
      if (chosenId && !normalizedCatalog.some((item) => item.id === chosenId)) {
        if (pickedByPersonRef.current) {
          setTakenOutPackage({ id: chosenId, name: selectedSoftwareNameRef.current, problem: keptMissing ?? "notFound" });
          setActiveStepIndex(0);
        }
        setSelectedSoftwareId("");
        setSelectedVersionId("");
      } else if (!chosenId && takenOutPackageRef.current?.problem === "unread") {
        const { id, name } = takenOutPackageRef.current;
        const back = normalizedCatalog.find((item) => item.id === id);
        if (back) {
          setTakenOutPackage(null);
          setSelectedSoftwareId(id);
          setSelectedVersionId(defaultVersionIdOf(back));
        } else {
          setTakenOutPackage({ id, name, problem: keptMissing ?? "notFound" });
        }
      } else if (!chosenId && !pickedByPersonRef.current) {
        const start = startingPackage(normalizedCatalog, initialCatalogId, fleetActive);
        if (start) {
          setSelectedSoftwareId(start.id);
          setSelectedVersionId(defaultVersionIdOf(start));
        }
      }
    } catch (err) {
      if (outdated()) return;
      const failure = loadErrorFromThrown(err);
      setLoadError(failure);
      if (!failure) redirecting = true;
    } finally {
      if (!redirecting && !outdated()) setLoading(false);
    }
  }, [initialCatalogId, fleetActive]);
  useEffect(() => {
    fetchData();
  }, [fetchData]);
  const activeStep = steps[activeStepIndex]?.id ?? "software";
  const serverPage = packagePage.read;
  const serverPageItems = serverPage?.data?.items;
  const filteredSoftware = useMemo(() => {
    const offered = (item: SoftwareOption) => !(fleetActive && item.orgId !== null);
    // What the server matched is shown as it is; it may have found the search in another field.
    if (serverPage) return withChange(serverPageItems ?? []).filter(offered);
    const normalized = query.trim().toLowerCase();
    return softwareOptions.filter(
      (item) =>
        offered(item) &&
        (!normalized || item.name.toLowerCase().includes(normalized) || item.vendor.toLowerCase().includes(normalized)),
    );
  }, [query, serverPage === null, serverPageItems, softwareOptions, fleetActive, withChange]);
  const packageReadFailed = (serverPage ? filteredSoftware : softwareOptions).some(
    (item) => item.readFailed && !(fleetActive && item.orgId !== null),
  );
  // The server has packages for this page, and a fleet deployment can use none of them.
  const onlyOrgPackagesHere =
    fleetActive && packagePage.total !== null && packagePage.total > (serverPage && query.trim() ? 0 : PACKAGE_PAGE_SIZE);
  // Leaving fleet mode (the header moved to one organization) drops what only
  // fleet mode offered: the partner groups, the request id and any result.
  useEffect(() => {
    if (fleetActive) return;
    setFleetGroupIds((current) => (current.length === 0 ? current : []));
    setFleetOutcome(null);
    fleetRequestRef.current = null;
  }, [fleetActive]);
  // A maintenance window belongs to one organization, so a fleet deployment and
  // "All organizations" cannot use one.
  const maintenanceWindows = useDeploymentWindows(
    !fleetActive && orgScope.scope === "org" ? orgScope.orgId : null,
    activeStep === "configure" || activeStep === "review",
  );
  const selectedWindow =
    maintenanceWindows.state.status === "ready"
      ? (maintenanceWindows.state.windows.find((item) => item.id === maintenanceWindowId) ?? null)
      : null;
  // The organization changed under the review step and took the window with it:
  // back to the schedule. Never fall back to an immediate start on our own.
  useEffect(() => {
    if (activeStep === "review" && scheduleType === "maintenance" && !selectedWindow && !deploying && !deploymentComplete) {
      setActiveStepIndex(CONFIGURE_STEP_INDEX);
    }
  }, [activeStep, deploying, deploymentComplete, scheduleType, selectedWindow]);
  const selectedSoftware = useMemo(
    () => softwareOptions.find((item) => item.id === selectedSoftwareId),
    [selectedSoftwareId, softwareOptions],
  );
  selectedSoftwareNameRef.current = selectedSoftware?.name ?? "";
  useEffect(() => {
    if (!fleetActive || !selectedSoftware || selectedSoftware.orgId === null) return;
    // Only a package the wizard chose itself gives way to another one.
    const replacement = pickedByPersonRef.current
      ? undefined
      : startingPackage(softwareOptions, initialCatalogId, true);
    setSelectedSoftwareId(replacement?.id ?? "");
    setSelectedVersionId(defaultVersionIdOf(replacement));
    if (pickedByPersonRef.current) {
      // Back to the first step, where the notice is and another one is picked.
      setTakenOutPackage({ id: selectedSoftware.id, name: selectedSoftware.name, problem: "oneOrganization" });
      setActiveStepIndex(0);
    }
  }, [fleetActive, initialCatalogId, selectedSoftware, softwareOptions]);
  const askedPackage = initialCatalogId
    ? softwareOptions.find((item) => item.id === initialCatalogId)
    : undefined;
  const askedPackageProblem: AskedPackageProblem | null = !askedPackage
    ? askedPackageMissing
    : askedPackage.readFailed
      ? "versionsUnread"
      : !isDeployableSoftware(askedPackage)
        ? "noVersion"
        : fleetActive && askedPackage.orgId !== null
          ? "oneOrganization"
          : null;
  // Outside fleet mode a package of one organization is no reason any more.
  const takenOut = takenOutPackage?.problem === "oneOrganization" && !fleetActive ? null : takenOutPackage;
  const selectedVersion = useMemo(
    () =>
      selectedSoftware?.versions.find(
        (item) => item.id === selectedVersionId,
      ) ?? null,
    [selectedSoftware, selectedVersionId],
  );
  useEffect(() => {
    if (!selectedSoftware) return;
    if (selectedSoftware.versions.length === 0) {
      if (selectedVersionId) setSelectedVersionId("");
      return;
    }
    const hasSelectedVersion = selectedSoftware.versions.some(
      (item) => item.id === selectedVersionId,
    );
    if (!hasSelectedVersion) {
      setSelectedVersionId(
        selectedSoftware.versions.find((item) => item.isLatest)?.id ??
          selectedSoftware.versions[0]?.id ??
          "",
      );
    }
  }, [selectedSoftware, selectedVersionId]);
  const selectedMethods = useMemo(
    () => enabledMethodsOf(selectedSoftware),
    [selectedSoftware],
  );
  const isManagerDeploy = useMemo(
    () => usesManagerPath(selectedSoftware),
    [selectedSoftware],
  );
  /** Homebrew cannot pin a version, so "Exact" needs a winget method. */
  const supportsExactVersion = useMemo(
    () => selectedMethods.some((method) => method.kind === "winget"),
    [selectedMethods],
  );
  // Reset the version intent whenever the selected package changes so a stale
  // "exact 3.0.20" can't ride along onto a Homebrew-only item.
  useEffect(() => {
    setVersionMode("latest");
    setRequestedVersion("");
  }, [selectedSoftwareId]);
  useEffect(() => {
    if (!supportsExactVersion && versionMode === "exact")
      setVersionMode("latest");
  }, [supportsExactVersion, versionMode]);
  const targetSummary = useMemo(
    () => getSelectedTargetSummary(targetMode, selectedDevices, targetConfig),
    [targetMode, selectedDevices, targetConfig],
  );
  const chosenTarget = useMemo<ChosenTarget | null>(() => {
    if (fleetActive) return { type: "groups", ids: fleetGroupIds, partnerWide: true };
    if (targetMode === "advanced") {
      if (targetConfig.type === "all") return null;
      if (targetConfig.type === "groups") return { type: "groups", ids: targetConfig.groupIds ?? [], partnerWide: false };
      if (targetConfig.type === "filter") return targetConfig.filter ? { type: "filter", filter: targetConfig.filter } : null;
    }
    return {
      type: "devices",
      ids: targetMode === "advanced" ? (targetConfig.deviceIds ?? []) : Array.from(selectedDevices),
      names: new Map(deviceOptions.options.map((device) => [device.id, device.displayName?.trim() || device.hostname])),
      reading: deviceOptions.state === "loading" || deviceOptions.state === "stale",
      onRetry: deviceOptions.retry,
    };
  }, [
    deviceOptions.options,
    deviceOptions.retry,
    deviceOptions.state,
    fleetActive,
    fleetGroupIds,
    selectedDevices,
    targetConfig,
    targetMode,
  ]);
  // The review step counts what a group, filter or all-devices target covers now.
  const deviceCount = useTargetDeviceCount(
    activeStep === "review" && !fleetActive && targetMode === "advanced" && targetConfig.type !== "devices"
      ? targetConfig
      : null,
    orgScope.scope === "org" ? orgScope.orgId : null,
  );
  /**
   * Devices in the current selection whose OS has no enabled install method —
   * the API creates them anyway and pre-fails each with
   * "No install method for this device OS", so warn before the deploy.
   * Only device-id selections can be checked; group/filter/all targeting is
   * resolved server-side and is deliberately not guessed at here.
   */
  const managerCoverageGaps = useMemo(() => {
    if (!isManagerDeploy) return [] as { os: string; count: number }[];
    const servable = new Set(selectedMethods.map((method) => method.platform));
    const deviceIds =
      targetMode === "advanced"
        ? targetConfig.type === "devices"
          ? (targetConfig.deviceIds ?? [])
          : []
        : Array.from(selectedDevices);
    const counts = new Map<string, number>();
    for (const deviceId of deviceIds) {
      const osType = deviceOsById.get(deviceId);
      // Not read yet: a device just added is not judged.
      if (osType === undefined) continue;
      const platform = methodPlatformForOs(osType);
      if (platform && servable.has(platform)) continue;
      const label = osLabel(osType);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([os, count]) => ({ os, count }));
  }, [
    deviceOsById,
    isManagerDeploy,
    selectedDevices,
    selectedMethods,
    targetConfig,
    targetMode,
  ]);
  const managerCoverageCallout =
    managerCoverageGaps.length > 0 ? (
      <div
        data-testid="manager-os-coverage"
        className="mb-4 rounded-md border border-amber-400/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-400"
      >
        {managerCoverageGaps.map((gap) => (
          <p key={gap.os}>
            {i18n.t("policies:software.deploymentWizard.managerOsCoverage", {
              count: gap.count,
              os: gap.os,
            })}
          </p>
        ))}
      </div>
    ) : null;
  // One that was chosen again since is not left out any more.
  const quarantinedCount = [...leftOutDeviceIds].filter((id) => !selectedDevices.has(id)).length;
  const notFoundCount = [...notFoundDeviceIds].filter((id) => !selectedDevices.has(id)).length;
  const leftOutNotice = (
    <>
      {quarantinedCount > 0 && (
        <p role="status" data-testid="deployment-preselect-left-out" className={LEFT_OUT_CLASS}>
          {i18n.t("policies:software.deploymentWizard.chosenQuarantinedLeftOut", {
            count: quarantinedCount,
          })}
        </p>
      )}
      {notFoundCount > 0 && (
        <p role="status" data-testid="deployment-preselect-not-found" className={LEFT_OUT_CLASS}>
          {i18n.t("policies:software.deploymentWizard.chosenNotFoundLeftOut", {
            count: notFoundCount,
          })}
        </p>
      )}
    </>
  );
  // Why Next refused the advanced target's filter (#14360); cleared once the target changes.
  const [targetFilterMessage, setTargetFilterMessage] = useState<string | null>(null);
  const handleTargetConfigChange = useCallback(
    (config: DeploymentTargetConfig) => {
      const { deviceIds, ...target } = config;
      setAdvancedTarget(target);
      setTargetFilterMessage(null);
      if (config.type === "devices" && deviceIds) setSelectedDevices(new Set(deviceIds));
    },
    [],
  );
  // Read on every render: a time that was ahead can pass while the wizard is open.
  const startIsPast = scheduleType === "scheduled" && isPast(scheduledAt);
  const canProceed = useMemo(() => {
    if (activeStep === "software") {
      if (!selectedSoftwareId) return false;
      if (isManagerDeploy)
        return versionMode === "latest" || requestedVersion.trim().length > 0;
      return Boolean(selectedVersionId);
    }
    if (activeStep === "targets") {
      if (fleetActive) return fleetGroupIds.length > 0;
      if (targetMode === "advanced") {
        if (targetConfig.type === "all") return advancedTargetsReady;
        if (targetConfig.type === "devices")
          return advancedTargetsReady && (targetConfig.deviceIds?.length ?? 0) > 0;
        if (targetConfig.type === "groups")
          return (targetConfig.groupIds?.length ?? 0) > 0;
        // Next stays enabled for a filter: an incomplete one is refused with a message on click.
        if (targetConfig.type === "filter") return true;
        return false;
      }
      // Next stays enabled for ticks that were not added: it says what is missing.
      return notAdded > 0 || (deviceOptions.canSubmit && selectedDevices.size > 0);
    }
    if (activeStep === "configure") {
      if (scheduleType === "scheduled") return Boolean(scheduledAt) && !startIsPast;
      if (scheduleType === "maintenance") return selectedWindow !== null;
      return true;
    }
    return true;
  }, [
    activeStep,
    advancedTargetsReady,
    deviceOptions.canSubmit,
    fleetActive,
    fleetGroupIds.length,
    isManagerDeploy,
    notAdded,
    requestedVersion,
    scheduleType,
    scheduledAt,
    selectedDevices.size,
    selectedSoftwareId,
    selectedVersionId,
    selectedWindow,
    startIsPast,
    targetConfig,
    targetMode,
    versionMode,
  ]);
  /** The start time passed since it was chosen: back to its field, which says so. True when it did. */
  const returnToPastStart = () => {
    if (scheduleType !== "scheduled" || !isPast(scheduledAt)) return false;
    setError(undefined);
    setActiveStepIndex(CONFIGURE_STEP_INDEX);
    return true;
  };
  /** The advanced target's filter problem, or null; only read on the advanced targets path. */
  const advancedTargetFilterError = (action: "next" | "save") =>
    targetMode === "advanced" ? targetFilterError(targetConfig, null, { action }) : null;
  const handleNext = () => {
    if (activeStep === "software") pickedByPersonRef.current = true;
    if (activeStep === "configure" && returnToPastStart()) return;
    if (activeStep === "targets") {
      const message = advancedTargetFilterError("next");
      setTargetFilterMessage(message);
      if (message) return;
      setNotAddedAsked(!fleetActive && notAdded > 0);
      if (!fleetActive && notAdded > 0) return;
    }
    setBegun(true);
    setActiveStepIndex((prev) => Math.min(prev + 1, steps.length - 1));
  };
  // The fleet request body (#13183); null until the choices make a valid one.
  const fleetBody = useMemo<FleetRequestBody | null>(() => {
    if (!fleetActive || !selectedSoftware || fleetGroupIds.length === 0) return null;
    if (!isManagerDeploy && !selectedVersionId) return null;
    if (scheduleType === "maintenance") return null;
    let scheduledIso: string | undefined;
    if (scheduleType === "scheduled") {
      const when = new Date(scheduledAt);
      if (Number.isNaN(when.getTime())) return null;
      scheduledIso = when.toISOString();
    }
    const versionLabel = isManagerDeploy
      ? versionMode === "exact"
        ? requestedVersion.trim()
        : "latest"
      : (selectedVersion?.version ?? "");
    return {
      name: `${selectedSoftware.name} ${versionLabel}`.trim(),
      ...(isManagerDeploy
        ? {
            catalogId: selectedSoftwareId,
            versionMode,
            ...(versionMode === "exact" ? { requestedVersion: requestedVersion.trim() } : {}),
          }
        : { softwareVersionId: selectedVersionId }),
      deploymentType: "install" as const,
      partnerGroupIds: fleetGroupIds,
      scheduleType: scheduleType === "scheduled" ? ("scheduled" as const) : ("immediate" as const),
      ...(scheduledIso ? { scheduledAt: scheduledIso } : {}),
      ...(forceReinstall ? { options: { forceReinstall: true } } : {}),
    };
  }, [
    fleetActive,
    fleetGroupIds,
    forceReinstall,
    isManagerDeploy,
    requestedVersion,
    scheduleType,
    scheduledAt,
    selectedSoftware,
    selectedSoftwareId,
    selectedVersion,
    selectedVersionId,
    versionMode,
  ]);
  const fleetBodyKey = fleetBody ? JSON.stringify(fleetBody) : "";
  // The review step asks the server what the request would reach; the same call
  // refuses a request over the device limit, so Create stays off until it answers.
  useEffect(() => {
    if (!fleetActive || activeStep !== "review" || fleetOutcome || !fleetBody) return;
    let live = true;
    setFleetPreview({ status: "loading" });
    previewFleetRequest(fleetBody).then(
      (preview) => {
        if (live) setFleetPreview({ status: "ready", preview });
      },
      (err: unknown) => {
        if (!live) return;
        const refused = err instanceof FleetRequestError ? err : null;
        setFleetPreview({
          status: "error",
          message:
            refused?.status === 403 && !refused.code
              ? `${i18n.t("policies:software.fleetDeployment.review.failed")} ${i18n.t("common:shared.accessDenied.message")}`
              : refused && (refused.code || refused.fromServer)
              ? fleetErrorMessage(refused.code, { error: refused.message, count: refused.count }, refused.message)
              : i18n.t("policies:software.fleetDeployment.review.failed"),
          warnings: refused?.warnings ?? [],
          retryable: !refused || refused.status < 400 || refused.status === 429 || refused.status >= 500,
        });
      },
    );
    return () => {
      live = false;
    };
  }, [fleetActive, activeStep, fleetOutcome, fleetBody, fleetPreviewAttempt]);
  // Set in the same click, before the button is drawn as disabled.
  const creatingRef = useRef(false);
  const fleetActiveRef = useRef(fleetActive);
  fleetActiveRef.current = fleetActive;
  const handleFleetDeploy = async () => {
    // A second submit while one is in flight (about 20 s for 500 devices) is never offered.
    if (creatingRef.current || !fleetBody) return;
    // A retry from the outcome is sent as it was, so that no organization gets a
    // second request; the server says when its time has passed.
    if (!fleetOutcome && returnToPastStart()) return;
    if (!fleetRequestRef.current || fleetRequestRef.current.key !== fleetBodyKey) {
      fleetRequestRef.current = { id: randomUuid(), key: fleetBodyKey };
    }
    const requestId = fleetRequestRef.current.id;
    creatingRef.current = true;
    setDeploying(true);
    setError(undefined);
    try {
      const result = await runAction<FleetCreateResult>({
        request: () => createFleetRequest(requestId, fleetBody),
        errorFallback: i18n.t("policies:software.deploymentWizard.deploymentFailed"),
        // The outcome screen explains an all-not-created answer; a 503 gets its own retry line below.
        suppressErrorToast: (status, code) => status === 503 || code === ERROR_CODES.FLEET_DEPLOYMENT_NOT_CREATED,
        friendly: (code, _message, body) =>
          code === ERROR_CODES.FLEET_DEPLOYMENT_TOO_MANY_DEVICES ? fleetErrorMessage(code, body, "") || undefined : undefined,
        parseSuccess: parseFleetResult,
        successMessage: (created) => {
          const count = created.organizations.filter((org) => org.outcome !== "not_created").length;
          return scheduleType === "scheduled"
            ? i18n.t("policies:software.fleetDeployment.submit.scheduled", { count, time: formatDateTime(new Date(scheduledAt)) })
            : i18n.t("policies:software.fleetDeployment.submit.started", { count });
        },
      });
      // The form moved to one organization meanwhile: it is another deployment, and the toast told of this one.
      if (fleetActiveRef.current) setFleetOutcome({ organizations: result.organizations, warnings: result.warnings, requestId });
      if (result.warnings.length) {
        showToast({
          message: i18n.t("policies:software.deploymentWizard.savedWithNotes", { notes: result.warnings.join(" ") }),
          type: "warning",
          duration: 0,
        });
      }
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (err instanceof ActionError && err.code === ERROR_CODES.FLEET_DEPLOYMENT_NOT_CREATED) {
        // Every organization failed: show each outcome and keep the request id for a retry.
        const body = err.body as Partial<FleetNotCreatedBody> | undefined;
        if (fleetActiveRef.current && Array.isArray(body?.organizations)) {
          setFleetOutcome({
            organizations: body.organizations,
            warnings: Array.isArray(body.warnings) ? body.warnings : [],
            requestId,
          });
          return;
        }
      }
      // The lock service is down: nothing was created, and the same request id is safe to send again.
      const message =
        err instanceof ActionError && err.status === 503
          ? i18n.t("policies:software.fleetDeployment.submit.unavailable")
          : err instanceof Error
            ? err.message
            : i18n.t("policies:software.deploymentWizard.deploymentFailed");
      if (fleetActiveRef.current) setError(message);
      // runAction toasted every other failure; it was told to stay quiet for these.
      if (!(err instanceof ActionError) || err.status === 503 || err.code === ERROR_CODES.FLEET_DEPLOYMENT_NOT_CREATED) {
        showToast({ message, type: "error" });
      }
    } finally {
      creatingRef.current = false;
      setDeploying(false);
    }
  };
  /** "Started" is true of an immediate deployment alone; the others wait for their time or window. */
  const createdMessage = (count: number) => {
    if (scheduleType === "scheduled") {
      const time = formatDateTime(new Date(scheduledAt));
      return count > 1
        ? i18n.t("policies:software.deploymentWizard.deploymentsCreatedScheduled", { count, time })
        : i18n.t("policies:software.deploymentWizard.deploymentCreatedScheduled", { time });
    }
    if (scheduleType === "maintenance" && selectedWindow) {
      const window = i18n.t("policies:software.deploymentWizard.windowOption", {
        name: selectedWindow.name,
        start: formatDateTime(selectedWindow.startTime),
        end: formatDateTime(selectedWindow.endTime),
      });
      return count > 1
        ? i18n.t("policies:software.deploymentWizard.deploymentsCreatedWindow", { count, window })
        : i18n.t("policies:software.deploymentWizard.deploymentCreatedWindow", { window });
    }
    return count > 1
      ? i18n.t("policies:software.deploymentWizard.deploymentsStartedSplit", { count })
      : i18n.t("policies:software.deploymentWizard.deploymentStarted");
  };
  const handleDeploy = async () => {
    if (creatingRef.current) return;
    // After a change of organization the form is for another deployment: what became of this one is told by a toast.
    const orgId = targetOrgId;
    const formMoved = () => targetOrgIdRef.current !== orgId;
    // Never send an incomplete filter, whichever way the review step was reached.
    const targetMessage = advancedTargetFilterError("save");
    if (targetMessage) {
      setError(targetMessage);
      return;
    }
    if (returnToPastStart()) return;
    try {
      if (!selectedVersionId && !isManagerDeploy) {
        throw new Error(
          i18n.t(
            "policies:software.deploymentWizard.selectASoftwareVersionBeforeDeploying",
          ),
        );
      }
      if (scheduleType === "maintenance" && (!selectedWindow || windowIsOver(selectedWindow))) {
        // Back to the schedule (see the effect above) with the windows read again.
        setMaintenanceWindowId("");
        maintenanceWindows.retry();
        throw new Error(i18n.t("policies:software.deploymentWizard.windowEnded"));
      }
      creatingRef.current = true;
      setDeploying(true);
      setError(undefined);
      // Exactly one of softwareVersionId / catalogId — the API rejects both.
      const source = isManagerDeploy
        ? {
            catalogId: selectedSoftwareId,
            versionMode,
            ...(versionMode === "exact"
              ? { requestedVersion: requestedVersion.trim() }
              : {}),
          }
        : { softwareVersionId: selectedVersionId };
      const versionLabel = isManagerDeploy
        ? versionMode === "exact"
          ? requestedVersion.trim()
          : "latest"
        : (selectedVersion?.version ?? "");
      const payload =
        targetMode === "advanced"
          ? {
              name: `${selectedSoftware?.name ?? "Software"} ${versionLabel}`.trim(),
              ...source,
              deploymentType: "install",
              targetType: targetConfig.type,
              targetIds:
                targetConfig.type === "devices"
                  ? targetConfig.deviceIds
                  : targetConfig.type === "groups"
                    ? targetConfig.groupIds
                    : undefined,
              targetFilter:
                targetConfig.type === "filter"
                  ? targetConfig.filter
                  : undefined,
              scheduleType,
              scheduledAt:
                scheduleType === "scheduled"
                  ? new Date(scheduledAt).toISOString()
                  : undefined,
              maintenanceWindowId:
                scheduleType === "maintenance" ? selectedWindow?.id : undefined,
              options: forceReinstall ? { forceReinstall: true } : undefined,
            }
          : {
              name: `${selectedSoftware?.name ?? "Software"} ${versionLabel}`.trim(),
              ...source,
              deploymentType: "install",
              targetType: "devices" as const,
              targetIds: Array.from(selectedDevices),
              scheduleType,
              scheduledAt:
                scheduleType === "scheduled"
                  ? new Date(scheduledAt).toISOString()
                  : undefined,
              maintenanceWindowId:
                scheduleType === "maintenance" ? selectedWindow?.id : undefined,
              options: forceReinstall ? { forceReinstall: true } : undefined,
            };
      const result = await runAction<{
        id?: string;
        status?: string;
        message?: string;
        deployments?: unknown[];
        warnings: string[];
      }>({
        request: () =>
          fetchWithAuth("/software/deployments", {
            method: "POST",
            body: JSON.stringify(payload),
          }),
        errorFallback: i18n.t(
          "policies:software.deploymentWizard.deploymentFailed",
        ),
        parseSuccess: (data) => {
          const raw = data as { data?: unknown; deployments?: unknown[]; warnings?: unknown };
          const d = raw?.data ?? data;
          return {
            ...((d ?? {}) as { id?: string; status?: string; message?: string }),
            deployments: raw?.deployments,
            warnings: Array.isArray(raw?.warnings)
              ? raw.warnings.filter((w): w is string => typeof w === "string")
              : [],
          };
        },
      });
      // Built-in EDR deploys return HTTP 200 with status 'failed' when the target
      // org is unmapped or the integration is disconnected — surface that.
      const failureMessage = extractDeployFailure(result);
      if (failureMessage) {
        if (!formMoved()) {
          // An id means the deployment exists, as Failed: show that instead of a form that would record another one.
          if (result.id) {
            setDeploymentId(result.id);
            setRecordedFailure(failureMessage);
            setDeploymentComplete(true);
          } else {
            setError(failureMessage);
          }
        }
        showToast({ message: failureMessage, type: "error" });
        return;
      }
      // A mixed Windows+macOS deploy is split by the API into one deployment
      // per platform (see createManagerDeployments in routes/software.ts) —
      // reflect that split in the confirmation view and toast rather than
      // silently describing only the first half.
      const splitCount = result?.deployments?.length ?? 1;
      if (!formMoved()) {
        setDeploymentCount(splitCount);
        setDeploymentId(result?.id ?? "deployment-created");
        setDeploymentComplete(true);
      }
      showToast({
        message: createdMessage(splitCount),
        type: "success",
      });
      if (result?.warnings.length) {
        showToast({
          message: i18n.t("policies:software.deploymentWizard.savedWithNotes", {
            notes: result.warnings.join(" "),
          }),
          type: "warning",
          // The completion view does not repeat these; keep them until dismissed.
          duration: 0,
        });
      }
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      const msg = err instanceof Error ? err.message : i18n.t("policies:software.deploymentWizard.deploymentFailed");
      if (!formMoved()) setError(msg);
      // A refusal can be about the window, so read them again: one that is gone is
      // no longer offered, and the effect above goes back to the schedule. A lost
      // request or a server fault says nothing about the window.
      if (scheduleType === "maintenance" && err instanceof ActionError && err.status >= 400 && err.status < 500) {
        maintenanceWindows.reload();
      }
      if (!(err instanceof ActionError))
        showToast({ message: msg, type: "error" });
    } finally {
      creatingRef.current = false;
      setDeploying(false);
    }
  };
  const resetWizard = () => {
    pickedByPersonRef.current = false;
    setBegun(false);
    setTakenOutPackage(null);
    const start = startingPackage(softwareOptions, initialCatalogId, fleetActive);
    setDeploymentComplete(false);
    setRecordedFailure(null);
    setDeploymentCount(1);
    setActiveStepIndex(0);
    setSelectedSoftwareId(start?.id ?? "");
    setSelectedVersionId(defaultVersionIdOf(start));
    setSelectedDevices(new Set());
    setFleetGroupIds([]);
    setFleetOutcome(null);
    fleetRequestRef.current = null;
    setVersionMode("latest");
    setRequestedVersion("");
    setScheduleType("immediate");
    setScheduledAt("");
    setMaintenanceWindowId("");
    setForceReinstall(false);
    setTargetMode("tree");
    setAdvancedTarget({ type: "devices" });
    // The next deployment starts with no preselection, so nothing was left out of it.
    setLeftOutDeviceIds(new Set());
    setNotFoundDeviceIds(new Set());
  };
  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-muted-foreground" />
          <p className="mt-4 text-sm text-muted-foreground">
            {i18n.t(
              "policies:software.deploymentWizard.loadingDeploymentOptions",
            )}
          </p>
        </div>
      </div>
    );
  }
  if (loadError) {
    return (
      <ErrorState
        kind={loadError.kind === "timeout" ? "timeout" : "error"}
        title={i18n.t("policies:software.deploymentWizard.catalogFailed")}
        message={loadError.message}
        onRetry={() => void fetchData()}
        testId="deployment-catalog-error"
      />
    );
  }
  if (fleetOutcome) {
    return (
      <div className="space-y-4">
        {error && (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}
        <FleetDeploymentOutcome
          organizations={fleetOutcome.organizations}
          warnings={fleetOutcome.warnings}
          retrying={deploying}
          onRetry={() => void handleFleetDeploy()}
          onViewRequest={() => {
            if (onViewFleetRequest) onViewFleetRequest(fleetOutcome.requestId);
            else window.location.assign(`/software#fleet-request=${encodeURIComponent(fleetOutcome.requestId)}`);
          }}
          onStartNew={resetWizard}
        />
      </div>
    );
  }
  if (deploymentComplete) {
    // The POST can succeed without echoing an id (older API shapes); the state
    // then holds the "deployment-created" sentinel, which is not linkable.
    const linkableDeploymentId =
      deploymentId && deploymentId !== "deployment-created" ? deploymentId : "";
    return (
      <div className="rounded-lg border bg-card p-6 text-center shadow-xs space-y-4">
        {recordedFailure !== null ? (
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-destructive/20">
            <XCircle className="h-8 w-8 text-destructive" />
          </div>
        ) : (
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-500/20">
            <CheckCircle className="h-8 w-8 text-emerald-500" />
          </div>
        )}
        <h2 className="text-xl font-semibold">
          {recordedFailure !== null
            ? i18n.t("policies:software.deploymentWizard.deploymentFailed")
            : i18n.t("policies:software.deploymentWizard.deploymentCreated")}
        </h2>
        {recordedFailure !== null && (
          <p className="text-sm" data-testid="deployment-failure-reason">
            {recordedFailure}
          </p>
        )}
        <p className="text-sm text-muted-foreground" data-testid="deployment-summary">
          {recordedFailure !== null
            ? i18n.t("policies:software.deploymentWizard.recordedAsFailed")
            : deploymentCount > 1
            ? i18n.t(
                "policies:software.deploymentWizard.yourDeploymentsWereSplitAndQueuedSuccessfully",
                { count: deploymentCount },
              )
            : i18n.t(
                "policies:software.deploymentWizard.yourDeploymentHasBeenQueuedSuccessfully",
              )}
        </p>
        <div className="flex items-center justify-center gap-2 pt-4">
          {linkableDeploymentId && (
            <button
              type="button"
              data-testid="view-deployment-button"
              onClick={() => {
                if (onViewDeployment) {
                  onViewDeployment(linkableDeploymentId);
                } else {
                  window.location.assign(
                    `/software#deployment=${linkableDeploymentId}`,
                  );
                }
              }}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {i18n.t("policies:software.deploymentWizard.viewDeployment")}
            </button>
          )}
          <button
            type="button"
            onClick={resetWizard}
            className={cn(
              "inline-flex h-10 items-center justify-center gap-2 rounded-md px-4 text-sm font-medium",
              linkableDeploymentId
                ? "border bg-background hover:bg-muted"
                : "bg-primary text-primary-foreground hover:bg-primary/90",
            )}
          >
            {i18n.t("policies:software.deploymentWizard.startNewDeployment")}
          </button>
        </div>
      </div>
    );
  }
  const renderStepContent = () => {
    if (activeStep === "software") {
      return (
        <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
          <div className="space-y-4">
            {fleetActive && (
              <p
                className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                data-testid="deployment-fleet-package-note"
              >
                {i18n.t("policies:software.fleetDeployment.packageNote")}
              </p>
            )}
            {takenOut && !selectedSoftware && (
              <AskedPackageNotice
                name={takenOut.name}
                problem={takenOut.problem}
                takenOut
                onRetry={() => void fetchData()}
              />
            )}
            {!takenOut && askedPackageProblem && !selectedSoftware && (
              <AskedPackageNotice
                name={askedPackage?.name ?? initialCatalogName}
                problem={askedPackageProblem}
                onRetry={() => void fetchData()}
              />
            )}
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                placeholder={i18n.t(
                  "policies:software.deploymentWizard.searchSoftware",
                )}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            {packageReadFailed && (
              <ErrorState
                size="sm"
                title={i18n.t("policies:software.deploymentWizard.packageReadFailed")}
                onRetry={() => (serverPage ? serverPage.reload() : void fetchData())}
                testId="deployment-package-read-error"
                retryTestId="deployment-package-read-retry"
              />
            )}
            <StateRegion label={i18n.t("policies:software.deploymentWizard.selectSoftware")} className="space-y-3">
              {serverPage?.error ? (
                <LoadErrorState
                  size="sm"
                  error={serverPage.error}
                  title={i18n.t("policies:software.deploymentWizard.catalogFailed")}
                  onRetry={serverPage.reload}
                  testId="deployment-package-page-error"
                />
              ) : (serverPage && !serverPage.data) || (packagePage.settling && filteredSoftware.length === 0) ? (
                <LoadingState layout="rows" columns={2} rows={4} testId="deployment-package-page-loading" />
              ) : filteredSoftware.length === 0 && query.trim() && !onlyOrgPackagesHere ? (
                <NoMatchState object={i18n.t('common:stateParts.objects.packages')} size="sm" onClearFilters={() => setQuery("")} testId="deployment-package-no-match" />
              ) : filteredSoftware.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {onlyOrgPackagesHere
                    ? i18n.t("policies:software.deploymentWizard.noFleetPackageOnPage")
                    : i18n.t("policies:software.deploymentWizard.noSoftwarePackagesAvailable")}
                </p>
              ) : (
                filteredSoftware.map((item) => {
                  const isDeployable = isDeployableSoftware(item);
                  const managerOnly = usesManagerPath(item);
                  const defaultVersion =
                    item.versions.find((version) => version.isLatest) ??
                    item.versions[0];
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={!isDeployable}
                      onClick={() => {
                        if (!isDeployable) return;
                        pickedByPersonRef.current = true;
                        setTakenOutPackage(null);
                        // One of another page joins the packages known here, where the later steps look it
                        // up; one read again takes the place of its earlier, maybe failed, read.
                        setSoftwareOptions((known) =>
                          known.some(({ id }) => id === item.id)
                            ? known.map((one) => (one.id === item.id ? item : one))
                            : [...known, item],
                        );
                        setSelectedSoftwareId(item.id);
                        setSelectedVersionId(defaultVersion?.id ?? "");
                      }}
                      className={cn(
                        "flex w-full items-center justify-between rounded-lg border px-4 py-3 text-left transition",
                        isDeployable
                          ? "hover:border-primary/50"
                          : "cursor-not-allowed opacity-60",
                        selectedSoftwareId === item.id
                          ? "border-primary bg-primary/5"
                          : "bg-card",
                      )}
                    >
                      <div>
                        <p className="text-sm font-semibold">{item.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.vendor} · {item.category}
                        </p>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {managerOnly
                          ? i18n.t(
                              "policies:software.deploymentWizard.managedByPackageManager",
                            )
                          : isDeployable
                            ? defaultVersion?.version
                            : item.readFailed
                              ? i18n.t("policies:software.deploymentWizard.versionsFailed")
                              : i18n.t(
                                  "policies:software.deploymentWizard.noVersions",
                                )}
                      </span>
                    </button>
                  );
                })
              )}
            </StateRegion>
            {packagePage.total !== null && (packagePage.total > PACKAGE_PAGE_SIZE || packagePage.page > 1) && (
              <div data-testid="deployment-package-pager">
                <ListPager
                  page={packagePage.page}
                  pageSize={PACKAGE_PAGE_SIZE}
                  pageSizes={[PACKAGE_PAGE_SIZE]}
                  total={packagePage.total}
                  pageRowCount={filteredSoftware.length}
                  busy={serverPage?.loading ?? false}
                  onPageChange={packagePage.setPage}
                  onPageSizeChange={() => undefined}
                  testId="deployment-package-pages"
                />
              </div>
            )}
          </div>

          <div className="rounded-lg border bg-card p-5 shadow-xs">
            <div className="flex items-center gap-2">
              <Server className="h-4 w-4 text-primary" />
              <h3 className="text-sm font-semibold">
                {i18n.t("policies:software.deploymentWizard.selectedSoftware")}
              </h3>
            </div>
            {selectedSoftware ? (
              <div className="mt-4 space-y-4">
                <div>
                  <p className="text-base font-semibold">
                    {selectedSoftware.name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {selectedSoftware.vendor}
                  </p>
                </div>
                {isManagerDeploy ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-1.5">
                      {selectedMethods.map((method) => (
                        <span
                          key={method.id}
                          className="inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-[11px] font-medium"
                        >
                          {methodKindLabel(method.kind)}
                          <span className="font-mono text-muted-foreground">
                            {method.packageId}
                          </span>
                        </span>
                      ))}
                    </div>
                    <fieldset className="space-y-2">
                      <legend className="text-xs font-semibold uppercase text-muted-foreground">
                        {i18n.t("policies:software.deploymentWizard.version")}
                      </legend>
                      <label className="flex items-start gap-2 text-sm">
                        <input
                          type="radio"
                          name="manager-version-mode"
                          value="latest"
                          checked={versionMode === "latest"}
                          onChange={() => setVersionMode("latest")}
                          className="mt-1 h-4 w-4"
                        />
                        <span>
                          {i18n.t(
                            "policies:software.deploymentWizard.versionModeLatest",
                          )}
                        </span>
                      </label>
                      {supportsExactVersion && (
                        <label className="flex items-start gap-2 text-sm">
                          <input
                            type="radio"
                            name="manager-version-mode"
                            value="exact"
                            checked={versionMode === "exact"}
                            onChange={() => setVersionMode("exact")}
                            className="mt-1 h-4 w-4"
                          />
                          <span>
                            {i18n.t(
                              "policies:software.deploymentWizard.versionModeExact",
                            )}
                          </span>
                        </label>
                      )}
                    </fieldset>
                    {versionMode === "exact" && (
                      <input
                        type="text"
                        data-testid="manager-exact-version"
                        value={requestedVersion}
                        onChange={(event) =>
                          setRequestedVersion(event.target.value)
                        }
                        placeholder={i18n.t(
                          "policies:software.deploymentWizard.versionNumberPlaceholder",
                        )}
                        aria-label={i18n.t(
                          "policies:software.deploymentWizard.versionModeExact",
                        )}
                        className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                    )}
                    <div className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">
                      {i18n.t(
                        "policies:software.deploymentWizard.managerInstallExplainer",
                      )}
                    </div>
                  </div>
                ) : selectedSoftware.versions.length > 0 ? (
                  <>
                    <div>
                      <label className="text-xs font-semibold uppercase text-muted-foreground">
                        {i18n.t("policies:software.deploymentWizard.version")}
                      </label>
                      <select
                        value={selectedVersionId}
                        onChange={(event) =>
                          setSelectedVersionId(event.target.value)
                        }
                        className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      >
                        {selectedSoftware.versions.map((version) => (
                          <option key={version.id} value={version.id}>
                            {version.version}
                            {version.isLatest
                              ? i18n.t(
                                  "policies:software.deploymentWizard.latest",
                                )
                              : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground">
                      {i18n.t(
                        "policies:software.deploymentWizard.latestBuildIsPreSelectedYouCan",
                      )}
                    </div>
                  </>
                ) : (
                  <div className="rounded-md border border-amber-400/40 bg-amber-500/10 p-3 text-xs text-amber-700">
                    {selectedSoftware.readFailed
                      ? i18n.t("policies:software.deploymentWizard.versionsFailed")
                      : i18n.t(
                          "policies:software.deploymentWizard.thisPackageCannotBeDeployedUntilAt",
                        )}
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-4 text-sm text-muted-foreground">
                {i18n.t(
                  "policies:software.deploymentWizard.selectASoftwarePackageToContinue",
                )}
              </p>
            )}
          </div>
        </div>
      );
    }
    if (activeStep === "targets" && fleetActive) {
      return (
        <div className="space-y-4" data-testid="deployment-fleet-targets">
          <p className="text-sm text-muted-foreground">
            {i18n.t("policies:software.fleetDeployment.targetsNote", { max: MAX_FLEET_DEPLOYMENT_DEVICES })}
          </p>
          <DeviceTargetSelector
            value={{ type: "groups", groupIds: fleetGroupIds }}
            onChange={(config) => setFleetGroupIds(config.groupIds ?? [])}
            modes={["groups"]}
            groupOwnerScope="partner"
            executionTarget
            showPreview={false}
          />
          <p className="text-xs text-muted-foreground" data-testid="deployment-fleet-policy-hint">
            {i18n.t("policies:software.fleetDeployment.policyHint.text")}{" "}
            <a href="/software-policies" className="underline underline-offset-4">
              {i18n.t("policies:software.fleetDeployment.policyHint.link")}
            </a>
          </p>
        </div>
      );
    }
    if (activeStep === "targets") {
      const targetModeToggle = (
        <div className="mb-4 flex items-center gap-2">
          <span className="text-sm font-medium text-muted-foreground">
            {i18n.t("policies:software.deploymentWizard.targetBy")}
          </span>
          <div className="flex rounded-md border">
            <button
              type="button"
              onClick={() => {
                setTargetMode("tree");
                setTargetFilterMessage(null);
              }}
              className={cn(
                "rounded-l-md px-3 py-1.5 text-xs font-medium transition",
                targetMode === "tree"
                  ? "bg-primary text-primary-foreground"
                  : "hover:bg-muted",
              )}
            >
              {i18n.t("policies:software.deploymentWizard.deviceList")}
            </button>
            <button
              type="button"
              onClick={() => {
                setTargetMode("advanced");
                setTargetFilterMessage(null);
              }}
              className={cn(
                "rounded-r-md px-3 py-1.5 text-xs font-medium transition",
                targetMode === "advanced"
                  ? "bg-primary text-primary-foreground"
                  : "hover:bg-muted",
              )}
            >
              {i18n.t("policies:software.deploymentWizard.advanced")}
            </button>
          </div>
        </div>
      );
      if (targetMode === "advanced") {
        return (
          <div>
            {targetModeToggle}
            {leftOutNotice}
            {managerCoverageCallout}
            <DeviceTargetSelector
              value={targetConfig}
              onChange={handleTargetConfigChange}
              modes={["all", "manual", "groups", "filter"]}
              showPreview={true}
              executionTarget
              excludeStatus="quarantined"
              orgId={orgScope.scope === "org" ? orgScope.orgId : undefined}
              onCanSubmitChange={setAdvancedTargetsReady}
            />
            {targetConfig.type === "groups" && orgScope.scope === "org" && mayDeployToAll && !initialDeviceIds?.length && (
              <p className="mt-2 text-xs text-muted-foreground">
                {i18n.t("scripts:scriptExecutionModal.groups.allOrganizationsHint")}
              </p>
            )}
            {targetFilterMessage && (
              <div
                role="alert"
                data-testid="deployment-target-filter-incomplete"
                className="mt-4 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
              >
                {targetFilterMessage}
              </div>
            )}
          </div>
        );
      }
      return (
        <div>
          {targetModeToggle}
          {leftOutNotice}
          {managerCoverageCallout}
          <div className="space-y-4">
            <ChosenDevices ids={selectedDevices} result={deviceOptions} onChange={setSelectedDevices} />
            <DeploymentDevicePicker
              // Another organization is another list: nothing of the former one stays.
              key={targetOrgId ?? ""}
              orgId={targetOrgId}
              chosen={selectedDevices}
              onAdd={(ids) => setSelectedDevices((current) => new Set([...current, ...ids]))}
              onRemove={(ids) => setSelectedDevices((current) => new Set([...current].filter((id) => !ids.includes(id))))}
              onTicked={setTicked}
            />
            <p className="text-xs text-muted-foreground">
              {i18n.t("policies:software.deploymentWizard.tipGroupsInAdvanced")}
            </p>
            {/* Beside Next, which was pressed: above the list it would be out of view. */}
            {notAddedAsked && notAdded > 0 && (
              <p
                role="alert"
                data-testid="deployment-ticks-not-added"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
              >
                {ticked?.mode === "matching"
                  ? i18n.t("policies:software.deploymentWizard.allMatchingNotAdded")
                  : i18n.t("policies:software.deploymentWizard.ticksNotAdded", { count: notAdded })}
              </p>
            )}
          </div>
        </div>
      );
    }
    if (activeStep === "configure") {
      return (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold">
              {i18n.t("policies:software.deploymentWizard.deploymentSchedule")}
            </h3>
          </div>
          <div className="mt-4 space-y-4">
            {scheduleOptions.map((option) => (
              <div key={option.id} className="rounded-md border p-4 text-sm">
                <label className="flex items-start gap-3">
                  <input
                    type="radio"
                    name="schedule"
                    value={option.id}
                    checked={scheduleType === option.id}
                    disabled={option.id === "maintenance" && maintenanceWindows.state.status !== "ready"}
                    aria-describedby={option.id === "maintenance" ? "deployment-window-status" : undefined}
                    onChange={() => {
                      // An error about the earlier schedule or window no longer applies.
                      setError(undefined);
                      setScheduleType(option.id as typeof scheduleType);
                    }}
                    className="mt-1 h-4 w-4"
                  />
                  <div>
                    <p className="font-medium">{option.label}</p>
                    <p className="text-xs text-muted-foreground">
                      {option.description}
                    </p>
                  </div>
                </label>
                {/* Outside the label: its Retry button is not part of the option's name. */}
                {option.id === "maintenance" && (
                  <div className="pl-7">
                    <MaintenanceWindowStatus
                      id="deployment-window-status"
                      state={maintenanceWindows.state}
                      onRetry={maintenanceWindows.retry}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
          {scheduleType === "scheduled" && (
            <div className="mt-4">
              <label
                htmlFor="deployment-scheduled-at"
                className="text-xs font-semibold uppercase text-muted-foreground"
              >
                {i18n.t("policies:software.deploymentWizard.scheduledDateTime")}
              </label>
              <input
                id="deployment-scheduled-at"
                type="datetime-local"
                value={scheduledAt}
                aria-invalid={startIsPast ? true : undefined}
                aria-describedby={startIsPast ? "deployment-scheduled-at-error" : undefined}
                onChange={(event) => {
                  // An error about the earlier time no longer applies.
                  setError(undefined);
                  setScheduledAt(event.target.value);
                }}
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              {startIsPast && (
                <p id="deployment-scheduled-at-error" role="alert" className="mt-1 text-xs text-destructive">
                  {i18n.t("policies:software.deploymentWizard.startInThePast")}
                </p>
              )}
            </div>
          )}
          {scheduleType === "maintenance" && maintenanceWindows.state.status === "ready" && (
            <MaintenanceWindowSelect
              windows={maintenanceWindows.state.windows}
              value={selectedWindow?.id ?? ""}
              onChange={(id) => {
                setError(undefined);
                setMaintenanceWindowId(id);
              }}
            />
          )}
          <label
            className="mt-4 flex items-start gap-2 text-sm"
            data-testid="force-reinstall-toggle"
          >
            <input
              type="checkbox"
              checked={forceReinstall}
              onChange={(event) => setForceReinstall(event.target.checked)}
              className="mt-0.5"
            />
            <span>
              {i18n.t(
                "policies:software.deploymentWizard.reinstallEvenIfAlreadyPresent",
              )}
              <span className="block text-xs text-muted-foreground">
                {i18n.t(
                  "policies:software.deploymentWizard.bypassesThePackageSDetectionRuleSkip",
                )}
              </span>
            </span>
          </label>
        </div>
      );
    }
    // Create waits until every chosen device was read, so that none is sent that can not receive it.
    const devicesUnchecked =
      !fleetActive &&
      (targetMode === "tree" || targetConfig.type === "devices") &&
      (!deviceOptions.canSubmit || selectedDevices.size === 0);
    const chosenTargetList = chosenTarget && (
      <ChosenTargets target={chosenTarget} org={orgScope.scope === "org" ? { id: orgScope.orgId, name: orgScope.org?.name } : null} />
    );
    return (
      <div className="space-y-4">
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2">
            <ClipboardList className="h-4 w-4 text-primary" />
            <h3 className="text-sm font-semibold">
              {i18n.t("policies:software.deploymentWizard.reviewDeployment")}
            </h3>
          </div>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            {orgScope.scope === "org" && (
              <div
                className="rounded-md border bg-muted/30 p-4"
                data-testid="deployment-review-organization"
              >
                <p className="text-xs uppercase text-muted-foreground">
                  {i18n.t("policies:software.deploymentWizard.organization")}
                </p>
                <p className="mt-2 text-sm font-semibold">
                  {orgScope.org?.name ?? "—"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {i18n.t(
                    "policies:software.deploymentWizard.allTargetsBelongToThisOrganization",
                  )}
                </p>
              </div>
            )}
            <div className="rounded-md border bg-muted/30 p-4">
              <p className="text-xs uppercase text-muted-foreground">
                {i18n.t("policies:software.deploymentWizard.software")}
              </p>
              <p className="mt-2 text-sm font-semibold">
                {selectedSoftware?.name ?? "—"}
              </p>
              <p className="text-xs text-muted-foreground">
                {i18n.t("policies:software.deploymentWizard.version2")}
                {isManagerDeploy
                  ? versionMode === "exact"
                    ? requestedVersion.trim() || "—"
                    : i18n.t(
                        "policies:software.deploymentWizard.versionModeLatestShort",
                      )
                  : (selectedVersion?.version ?? "—")}
              </p>
              {forceReinstall && (
                <p className="mt-1 text-xs font-medium" data-testid="deployment-review-force-reinstall">
                  {i18n.t("policies:software.deploymentWizard.reinstallEvenIfAlreadyPresent")}
                </p>
              )}
            </div>
            {fleetActive ? (
              <FleetDeploymentReview state={fleetPreview} onRetry={() => setFleetPreviewAttempt((n) => n + 1)}>{chosenTargetList}</FleetDeploymentReview>
            ) : (
              <div className="rounded-md border bg-muted/30 p-4" data-testid="deployment-review-targets">
                <p className="text-xs uppercase text-muted-foreground">
                  {i18n.t("policies:software.deploymentWizard.targets")}
                </p>
                <p className="mt-2 text-sm font-semibold">
                  {targetSummary.headline}
                </p>
                <TargetDeviceCountLine state={deviceCount.state} onRetry={deviceCount.retry} />
                <p className="text-xs text-muted-foreground">
                  {targetSummary.detail}
                </p>
                {chosenTargetList}
              </div>
            )}
            <div className="rounded-md border bg-muted/30 p-4" data-testid="deployment-review-schedule">
              <p className="text-xs uppercase text-muted-foreground">
                {i18n.t("policies:software.deploymentWizard.schedule")}
              </p>
              <p className="mt-2 text-sm font-semibold">
                {scheduleType === "immediate" &&
                  i18n.t("policies:software.deploymentWizard.immediate2")}
                {scheduleType === "scheduled" &&
                  i18n.t("policies:software.deploymentWizard.scheduled2")}
                {scheduleType === "maintenance" &&
                  i18n.t(
                    "policies:software.deploymentWizard.maintenanceWindow",
                  )}
              </p>
              <p className="text-xs text-muted-foreground">
                {scheduleType === "scheduled" && scheduledAt
                  ? i18n.t("policies:software.deploymentWizard.startsAt", {
                      time: formatDateTime(new Date(scheduledAt)),
                    })
                  : ""}
                {scheduleType === "maintenance" && selectedWindow
                  ? i18n.t("policies:software.deploymentWizard.windowOption", {
                      name: selectedWindow.name,
                      start: formatDateTime(selectedWindow.startTime),
                      end: formatDateTime(selectedWindow.endTime),
                    })
                  : ""}
                {scheduleType === "immediate"
                  ? i18n.t("policies:software.deploymentWizard.startsWhenCreated")
                  : ""}
              </p>
            </div>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}

        {leftOutNotice}

        <div className="space-y-4">
          {deploying && (
            <ProgressBar
              current={0}
              total={targetSummary.progressTotal ?? 1}
              label={i18n.t(
                "policies:software.deploymentWizard.creatingDeployment2",
              )}
              showCount={false}
            />
          )}
          <button
            type="button"
            data-testid="deployment-create-button"
            onClick={fleetActive ? () => void handleFleetDeploy() : handleDeploy}
            disabled={
              deploying ||
              devicesUnchecked ||
              deviceCount.state.status === "refused" ||
              (fleetActive && (!fleetBody || fleetPreview.status !== "ready"))
            }
            className="inline-flex h-11 items-center justify-center gap-2 rounded-md bg-primary px-6 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {deploying ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {i18n.t(
                  "policies:software.deploymentWizard.creatingDeployment",
                )}
              </>
            ) : (
              i18n.t("policies:software.deploymentWizard.createDeployment")
            )}
          </button>
        </div>
      </div>
    );
  };
  return (
    <div className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight">
            {i18n.t("policies:software.deploymentWizard.deploymentWizard")}
          </h1>
          {fleetActive && (
            <span className="text-sm text-muted-foreground" data-testid="deployment-fleet-context">
              {i18n.t("policies:software.fleetDeployment.context")}
            </span>
          )}
          {orgScope.scope === "org" && (
            <span
              className="inline-flex items-center gap-1.5 text-sm text-muted-foreground"
              data-testid="deployment-org-context"
            >
              {i18n.t("policies:software.deploymentWizard.deployingTo")}
              <ScopeBadge
                orgId={orgScope.orgId}
                partnerId={null}
                isSystem={false}
                orgName={orgScope.org?.name}
              />
            </span>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          {i18n.t(
            "policies:software.deploymentWizard.guideADeploymentThroughSelectionTargetingAnd",
          )}
        </p>
      </div>

      {error && activeStep !== "review" && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {steps.map((step, index) => {
            const isActive = index === activeStepIndex;
            const isCompleted = index < activeStepIndex;
            return (
              <div key={step.id} className="flex items-center gap-3">
                <div
                  className={cn(
                    "flex h-9 w-9 items-center justify-center rounded-full border text-sm font-semibold",
                    isCompleted &&
                      "border-emerald-500 bg-emerald-500 text-white",
                    isActive && !isCompleted && "border-primary text-primary",
                    !isActive && !isCompleted && "text-muted-foreground",
                  )}
                >
                  {isCompleted ? (
                    <CheckCircle className="h-4 w-4" />
                  ) : (
                    index + 1
                  )}
                </div>
                <div>
                  <p
                    className={cn(
                      "text-sm font-medium",
                      isActive ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {step.label}
                  </p>
                </div>
                {index < steps.length - 1 && (
                  <ChevronRight className="h-4 w-4 text-muted-foreground" />
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div>{renderStepContent()}</div>

      {/* In view under a long list of devices; the offset is the padding of the window. While devices are
          ticked on a phone, the list's selection bar has that place, and the buttons stay above it at the end. */}
      <div className={cn("sticky -bottom-5 z-10 -mb-5 flex items-center justify-between border-t bg-background py-3", hasTicks && "max-sm:static max-sm:mb-0 max-sm:pb-28")}>
        <button
          type="button"
          onClick={() => setActiveStepIndex((prev) => Math.max(prev - 1, 0))}
          disabled={activeStepIndex === 0 || deploying}
          className="inline-flex h-10 items-center justify-center rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          {i18n.t("common:actions.back")}
        </button>
        {activeStepIndex < steps.length - 1 && (
          <button
            type="button"
            onClick={handleNext}
            disabled={!canProceed}
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {i18n.t("common:actions.next")}
          </button>
        )}
      </div>
    </div>
  );
}
