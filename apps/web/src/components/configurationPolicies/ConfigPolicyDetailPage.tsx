import { flushSync } from "react-dom";
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import Breadcrumbs from "../layout/Breadcrumbs";
import { useJwtClaims } from "@/lib/authScope";
import { usePermissions } from "@/lib/permissions";
import { extractApiError } from "@/lib/apiError";
import { parseHashGrammar } from "@/lib/hashParams";
import { keepHashAcrossOrgSwitch } from "@/lib/orgSwitch";
import { navigateTo } from "@/lib/navigation";
import { useHashState } from "@/lib/useHashState";
import { orgAgnosticListHash } from "@/lib/useListUrlState";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useTranslation } from "react-i18next";
import { i18n, syncDocumentLocaleMetadata, TITLE_KEY_META_NAME } from "@/lib/i18n";
import { showToast } from "../shared/Toast";
import { Drawer } from "../shared/Drawer";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { RecordHeader, RecordState, type RecordStatus } from "../shared/record";
import { StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from "../shared/states";
import { useUnsavedGuard } from "../settings/partnerSettings/useUnsavedGuard";
import AppliesToStrip from "./AppliesToStrip";
import { appliesToState, parseAppliesTo, type ConfigPolicyAppliesToSummary } from "./appliesToSummary";
// The web layer only aliases the bare `@breeze/shared` root and the
// `/reportPdf` subpath (see apps/web/vitest.config.ts + tsconfig.json) — the
// `/constants` subpath isn't wired up here, so import from the root, which
// re-exports it.
import { ORG_SCOPED_ONLY_FEATURE_TYPES } from '@breeze/shared';
import type { FeatureType, FeatureLink, ParentPolicySummary } from './featureTabs/types';
import { FEATURE_META } from './featureTabs/types';
import { useFeatureLink } from './featureTabs/useFeatureLink';
import { FeatureDirtyReporterContext, FeatureReadOnlyContext } from './featureTabs/featureEditing';
import AppliesToPanel from './appliesTo/AppliesToPanel';
import { fetchPolicyReach, type ConfigPolicyReach } from './appliesTo/appliesToApi';
import type { PickerOwner } from './appliesTo/TargetPicker';
import FeatureRail, { type RailKey } from './page/FeatureRail';
import { FIRST_RAIL_FEATURE, featureState } from './page/featureState';
import OutrankedLine from './page/OutrankedLine';
import { usePolicyPrecedence } from './page/usePolicyPrecedence';
import { POLICIES_HREF, policyBreadcrumbs, policyHeader } from './page/PolicyHeader';
import PolicyRereadNotice from './page/PolicyRereadNotice';
import DeletePolicyDialog from './page/DeletePolicyDialog';
import PolicyDetailsForm, { type PolicyDetails } from './page/PolicyDetailsForm';
import { usePolicyStateActions } from './page/PolicyStateActions';
import type { PolicyStatus } from './page/PolicyHeader';
import { FeaturePolicyContext, type FeaturePolicyInfo } from './featureTabs/featurePolicyContext';
import { FeatureExecutionContext } from './featureTabs/FeatureTabShell';
import { resolveViewerAccess } from './page/viewerAccess';
import { configFeatureLabel } from './configPolicyLabels';
import UnavailableFeaturePanel from './page/UnavailableFeaturePanel';
import CopyPolicyDialog from './page/CopyPolicyDialog';
import { creatorKind } from './page/policyOwner';
import PolicyFeatureEditor from './page/PolicyFeatureEditor';
import ComplianceStatusTab, { COMPLIANCE_STATUS_FILTERS } from './ComplianceStatusTab';
import PolicyCreateHeader from './page/PolicyCreateHeader';
import { usePolicyDraft, type CreatedPolicy } from './page/usePolicyDraft';
import { useDraftParent } from './page/useDraftParent';
import { usePolicyActivation } from './page/usePolicyActivation';
import { useAllowlistConfirm } from '../software/useAllowlistConfirm';
import { readAddedImpact, readPolicySoftwareLink } from '../software/allowlistReach';
import { PolicyCreateContext, type PolicyCreateApi } from './featureTabs/policyCreateContext';
import { usePageItemName } from '../layout/usePageItemName';

type PolicyDetail = {
  id: string;
  name: string;
  description?: string;
  status: "active" | "inactive" | "archived";
  orgId: string | null;
  partnerId: string | null;
  // Owning org's name, joined in by the API for org-owned policies.
  orgName?: string | null;
  createdAt?: string;
  updatedAt?: string;
  featureLinks: FeatureLink[];
  parentPolicyId: string | null;
  parentPolicy: ParentPolicySummary | null;
  childPolicies: { id: string; name: string }[];
  // Where the policy applies (#12306). Absent when the API is a release
  // behind; parsed with parseAppliesTo, which turns that into "unknown".
  appliesTo?: unknown;
  // What the caller may do with this policy (W03a). Absent when the API is a
  // release behind; parsed with parsePolicyAccess.
  access?: unknown;
};

// Which features the page offers. Derived from FEATURE_META keys (not a
// hand-listed subset) so it stays in lockstep with the canonical registry
// (#2004); featureTypeParity.test.ts asserts it. The rail orders them.
export const FEATURE_TYPES = Object.keys(FEATURE_META) as FeatureType[];

const SECTIONS: RailKey[] = [...FEATURE_TYPES, "compliance_status"];

// Preserve saved links to the retired tabs and canonicalize their hashes.
export const LEGACY_TAB_ALIASES: Record<'alert_rule' | 'monitoring', 'monitors'> = {
  alert_rule: 'monitors',
  monitoring: 'monitors',
};

// The Assignments tab became the always-visible Applies-to strip (#12306).
// Old `#assignments` links keep working: they open the strip's drawer over
// whichever feature was showing.
const APPLIES_TO_HASH_ALIAS = 'assignments';
// The Overview tab became the header and its details form (#12469). Old
// `#overview` links land on the first feature with the details form open.
const OVERVIEW_HASH_ALIAS = 'overview';

// A policy that does not exist yet applies nowhere and has no children.
const NOT_APPLIED: ConfigPolicyAppliesToSummary = {
  assignmentCount: 0,
  allOrganizations: false,
  targets: [],
  childPolicyCount: 0,
};

type HashRequest = RailKey | keyof typeof LEGACY_TAB_ALIASES | typeof APPLIES_TO_HASH_ALIAS | typeof OVERVIEW_HASH_ALIAS;
const HASH_REQUESTS: HashRequest[] = [
  ...SECTIONS,
  ...(Object.keys(LEGACY_TAB_ALIASES) as (keyof typeof LEGACY_TAB_ALIASES)[]),
  APPLIES_TO_HASH_ALIAS,
  OVERVIEW_HASH_ALIAS,
];

const KEPT_HASH = { tabs: HASH_REQUESTS, filters: COMPLIANCE_STATUS_FILTERS };

// Adopt the hash before paint on the client, as useHashState does; useEffect on
// the server, where layout effects warn.
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const replaceHash = (section: RailKey) => {
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}#${section}`,
  );
};

type ConfigPolicyDetailPageProps = {
  policyId?: string;
};
export default function ConfigPolicyDetailPage({
  policyId,
}: ConfigPolicyDetailPageProps) {
  useTranslation("policies");
  // One page for create and edit (plan W03d C1). Without a policyId this is
  // /configuration-policies/new: every feature is browsable, and the first
  // feature Save, Activate or Don't apply yet creates the policy, inactive.
  // The page then switches to edit mode in place (no reload).
  const isCreatePage = !policyId;
  const onCreatedRef = useRef<(row: CreatedPolicy) => void>(() => {});
  const draftApi = usePolicyDraft({ enabled: isCreatePage, onCreated: (row) => onCreatedRef.current(row) });
  const id = policyId ?? draftApi.createdId ?? undefined;
  // For callbacks that outlive the render that made them: the save that creates
  // the policy began when there was no id yet (#13795). onCreated sets it at
  // once, as the feature's save can be answered before the next render.
  const idRef = useRef(id);
  if (id) idRef.current = id;
  const createMode = !id;
  const organizations = useOrgStore((s) => s.organizations);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // The hash is a request; `shown` is the feature on screen. Keeping them
  // apart lets an alias (`#assignments`, `#overview`, a retired tab id) be
  // resolved without mounting the wrong feature first. The hash is not
  // available during SSR, so both start at the server-rendered default
  // (#2421).
  // Compliance Status keeps its filter and page after the feature
  // (`#compliance_status&status=error`), so only the head of the hash is read.
  const [requested, setRequested] = useHashState<HashRequest>(FIRST_RAIL_FEATURE, (hash) =>
    HASH_REQUESTS.find((request) => request === parseHashGrammar(hash, HASH_REQUESTS).tab),
  );
  // The feature and the filter of its list stay when the header switches the organization.
  useEffect(() => keepHashAcrossOrgSwitch(() => orgAgnosticListHash(window.location.hash, KEPT_HASH)), []);
  const [shown, setShown] = useState<RailKey>(FIRST_RAIL_FEATURE);
  const shownRef = useRef<RailKey>(shown);
  shownRef.current = shown;
  // The Applies-to drawer is an overlay, not a navigable view, so its open
  // state is local; only the legacy `#assignments` alias opens it from a URL.
  const [appliesToOpen, setAppliesToOpen] = useState(false);
  // 'activate': the drawer asks for the applies-to decision Activate needs
  // (W03d C3) on a policy that applies nowhere yet. The panel's policy id is
  // fixed when it opens, so a create during Activate does not reload it.
  const [appliesToMode, setAppliesToMode] = useState<{ kind: 'edit' } | { kind: 'activate'; policyId: string | null }>({ kind: 'edit' });
  // The first feature Save created the policy but the feature itself failed.
  const [firstSaveFailed, setFirstSaveFailed] = useState<FeatureType | null>(null);
  // The panel holds a staged draft; while it is dirty the drawer will not close
  // (Apply or Discard first).
  const [appliesToDirty, setAppliesToDirtyState] = useState(false);
  const appliesToDirtyRef = useRef(false);
  const setAppliesToDirty = useCallback((dirty: boolean) => {
    appliesToDirtyRef.current = dirty;
    setAppliesToDirtyState(dirty);
  }, []);
  // The details form (name, description, status) under the header.
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Copy (#12309): null = closed; 'organization' starts the copy at one
  // organization (OneDrive Helper on an MSP-managed policy, plan D17).
  const [copyOpen, setCopyOpen] = useState<null | "source" | "organization">(null);
  const [detailsDirty, setDetailsDirtyState] = useState(false);
  const detailsDirtyRef = useRef(false);
  const setDetailsDirty = useCallback((dirty: boolean) => {
    detailsDirtyRef.current = dirty;
    setDetailsDirtyState(dirty);
  }, []);
  // Unsaved changes on the open feature (plan D16): FeatureTabShell reports
  // them. The ref is what the hash handler and the rail read synchronously;
  // the other two dirty refs are for a re-read, which asks when it is answered.
  const [featureDirty, setFeatureDirtyState] = useState(false);
  const featureDirtyRef = useRef(false);
  const setFeatureDirty = useCallback((dirty: boolean) => {
    featureDirtyRef.current = dirty;
    setFeatureDirtyState(dirty);
  }, []);
  // A switch away from a dirty feature, waiting on Discard or Stay.
  const [pendingSwitch, setPendingSwitch] = useState<{ target: RailKey; openDetails: boolean } | null>(null);
  // The policy's device count (#12467). null = unknown (not loaded, or the read
  // failed): the counts are left out and the page stays usable.
  const [reach, setReach] = useState<ConfigPolicyReach | null>(null);
  const [reachFailed, setReachFailed] = useState(false);
  // Where another policy wins each feature (#12472). null = unknown: no line.
  const { precedence, failed: precedenceFailed, reload: reloadPrecedenceNow } = usePolicyPrecedence(id);
  // A save or Activate that created the policy runs in a closure from before
  // the create, where the id was still unknown: always reload the current one.
  const reloadPrecedenceRef = useRef(reloadPrecedenceNow);
  reloadPrecedenceRef.current = reloadPrecedenceNow;
  const reloadPrecedence = useCallback(() => reloadPrecedenceRef.current(), []);

  useIsomorphicLayoutEffect(() => {
    const current = shownRef.current;
    let target: RailKey;
    const openDetails = requested === OVERVIEW_HASH_ALIAS;
    if (requested === APPLIES_TO_HASH_ALIAS) {
      target = current;
      setAppliesToOpen(true);
    } else if (requested === OVERVIEW_HASH_ALIAS) {
      target = FIRST_RAIL_FEATURE;
    } else if (Object.prototype.hasOwnProperty.call(LEGACY_TAB_ALIASES, requested)) {
      target = LEGACY_TAB_ALIASES[requested as keyof typeof LEGACY_TAB_ALIASES];
    } else {
      target = requested as RailKey;
    }
    if (target !== current && featureDirtyRef.current) {
      // The hash moved off a feature with unsaved changes (back button, a
      // link, a typed hash). Keep the feature on screen and its URL, and ask.
      replaceHash(current);
      setRequested(current);
      setPendingSwitch({ target, openDetails });
      return;
    }
    if (openDetails) setDetailsOpen(true);
    if (requested !== target) {
      // Canonicalize the alias, and reset the request so the same alias
      // arriving again still registers as a change.
      replaceHash(target);
      setRequested(target);
    }
    setShown(target);
  }, [requested, setRequested]);

  // Reflect the selected feature in the URL hash so it is deep-linkable and
  // the contextual help button resolves to the right per-feature doc.
  const goToSection = useCallback(
    (id: RailKey) => {
      if (typeof window !== "undefined") window.location.hash = id;
      setRequested(id);
      setShown(id);
    },
    [setRequested],
  );
  const selectSection = useCallback(
    (id: RailKey) => {
      if (id === shownRef.current) return;
      if (featureDirtyRef.current) {
        setPendingSwitch({ target: id, openDetails: false });
        return;
      }
      goToSection(id);
    },
    [goToSection],
  );
  const discardAndSwitch = useCallback(() => {
    const pending = pendingSwitch;
    setPendingSwitch(null);
    if (!pending) return;
    setFeatureDirty(false);
    goToSection(pending.target);
    if (pending.openDetails) setDetailsOpen(true);
  }, [pendingSwitch, goToSection, setFeatureDirty]);
  // Browser unload, Astro soft navigation and keyboard chords (#12469).
  useUnsavedGuard(
    featureDirty || detailsDirty || appliesToDirty || draftApi.dirty,
    i18n.t("policies:configurationPolicies.configPolicyDetailPage.unsavedLeaveConfirm"),
  );
  const [policy, setPolicy] = useState<PolicyDetail | null>(null);
  // The policy's own read. A policy being created has nothing to read yet.
  const [status, setStatus] = useState<RecordStatus>(policyId ? "loading" : "ready");
  // A re-read answered 403 or 404 while something was unsaved: the page stays
  // and says so.
  const [rereadRefusal, setRereadRefusal] = useState<LoadError | null>(null);
  const [rereading, setRereading] = useState(false);
  // Only the newest read of the policy may decide what the page shows.
  const policyReq = useRef(0);
  // Feature links state (fetched on mount, not gated by the open feature)
  const [featureLinks, setFeatureLinks] = useState<FeatureLink[]>([]);
  // Before the create, the page renders the draft as an inactive policy that
  // applies nowhere, owned as the Managed-by line says.
  const { summary: draftParent, failed: draftParentFailed } = useDraftParent(
    isCreatePage && !policy ? draftApi.draft.parent : null,
  );
  const draftPolicy = useMemo<PolicyDetail | null>(() => {
    if (!createMode) return null;
    const d = draftApi.draft;
    return {
      id: "",
      name: d.name,
      description: d.description,
      status: "inactive",
      orgId: d.owner.kind === "org" ? d.owner.orgId : null,
      partnerId: draftApi.partnerId,
      featureLinks: [],
      parentPolicyId: d.parent?.id ?? null,
      parentPolicy: draftParent,
      childPolicies: [],
      appliesTo: NOT_APPLIED,
    };
  }, [createMode, draftApi.draft, draftApi.partnerId, draftParent]);
  const current = policy ?? draftPolicy;
  // MSP-managed: decided by the Managed-by line before the create.
  const mspManaged = createMode ? draftApi.draft.owner.kind === "msp" : current?.orgId === null;
  // Removal affordance for a leftover feature link on a gated (org-only)
  // feature — see the gated panel below. MSP-managed policies can't author
  // these features, but a link may pre-date the restriction (or arrive via
  // backfill); the editor is never rendered for gated features, so without
  // this the link would be stuck with no way to view or remove it.
  const {
    remove: removeGatedLink,
    saving: removingGatedLink,
    error: gatedRemoveError,
  } = useFeatureLink(id ?? "");
  // Policy-level parent (#5080). `parent_policy_id` is a persisted, validated
  // column returned by the API, and the API embeds the parent's assembled
  // feature links on `policy.parentPolicy` (no second fetch, no `?linked=`).
  const linkedPolicyId = current?.parentPolicyId ?? null;
  const parentFeatureLinks = current?.parentPolicy?.featureLinks ?? [];
  // The parent embed is fetched server-side without the org-scoped
  // `policyAccessCondition` filter (see spec "API"), so an MSP-managed parent
  // is always present in `policy.parentPolicy` — but an org-scoped caller
  // still can't OPEN that policy's own page (it 404s under
  // `policyAccessCondition`). Only link when the caller is partner-scoped or
  // the parent is owned by the same org as this policy. `useJwtClaims` (not
  // the one-shot `getJwtClaims()`) because this is a rendered decision that
  // must not freeze a cold-load's pre-token answer; unresolved fails closed
  // to the non-partner branch, which still allows the same-org case through.
  const jwtClaims = useJwtClaims();
  const isPartnerScope =
    jwtClaims.status === "resolved" &&
    jwtClaims.claims.scope === "partner" &&
    !!jwtClaims.claims.partnerId;
  const canOpenParent =
    isPartnerScope || (current?.parentPolicy != null && current.parentPolicy.orgId === current.orgId);
  // What this viewer may change (spec "States", Viewer). UX only: every write
  // route re-checks on the server.
  const permissions = useAuthStore((s) => s.user?.permissions);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide);
  const viewer = useMemo(
    () =>
      resolveViewerAccess({
        access: policy?.access,
        policyOrgId: mspManaged ? null : (current?.orgId ?? "draft"),
        claims: jwtClaims,
        permissions,
        canManagePartnerWide,
      }),
    [policy?.access, mspManaged, current?.orgId, jwtClaims, permissions, canManagePartnerWide],
  );
  const readOnly = !viewer.canEdit;
  // Copy creates a policy the caller owns, so it is offered to a read-only
  // viewer of an MSP-managed policy too (#11776). A role without
  // devices.write and a site-restricted user cannot create one. UX only:
  // the copy route re-checks the source, the owner and every gate.
  const canCopy =
    !createMode && viewer.reason !== "no_write_permission" && viewer.reason !== "site_restricted";
  onCreatedRef.current = (row: CreatedPolicy) => {
    idRef.current = row.id;
    setPolicy({
      id: row.id,
      name: row.name,
      description: row.description ?? undefined,
      status: row.status,
      orgId: row.orgId,
      partnerId: row.partnerId,
      orgName: row.orgId ? (organizations.find((o) => o.id === row.orgId)?.name ?? null) : null,
      featureLinks: [],
      parentPolicyId: row.parentPolicyId,
      parentPolicy: draftParent,
      childPolicies: [],
      appliesTo: NOT_APPLIED,
    });
    // The page is the new policy's page now; a reload must open it, not /new.
    window.history.replaceState(window.history.state, "", `/configuration-policies/${row.id}#${shownRef.current}`);
    // Its browser title too, which the server rendered for /new.
    document
      .querySelector(`meta[name="${TITLE_KEY_META_NAME}"]`)
      ?.setAttribute("content", "titles.configurationPoliciesDetail");
    syncDocumentLocaleMetadata();
  };
  const createApi = useMemo<PolicyCreateApi | null>(
    () =>
      isCreatePage
        ? {
            ensurePolicy: () => draftApi.ensurePolicy(),
            reportFirstFeatureSave: ({ featureType, ok }) => {
              setFirstSaveFailed(ok ? null : featureType);
              void refreshPolicyRef.current();
            },
          }
        : null,
    [isCreatePage, draftApi.ensurePolicy],
  );
  const fetchPolicy = useCallback(async () => {
    if (!policyId) return;
    policyReq.current++;
    setStatus("loading");
    setRereadRefusal(null);
    try {
      const response = await fetchWithAuth(`/configuration-policies/${policyId}`);
      if (!response.ok) throw loadErrorFromStatus(response.status, await response.json().catch(() => undefined));
      const data = await response.json();
      setPolicy(data);
      setFeatureLinks(data.featureLinks ?? []);
      setStatus("ready");
    } catch (err) {
      // Null: an ended session. The auth redirect is on its way.
      const failure = loadErrorFromThrown(err);
      if (failure) setStatus(failure);
    }
  }, [policyId]);
  // Re-read the policy without the loading swap, so the open feature stays
  // mounted. Used after the Applies-to drawer closes and after a details save
  // (the PATCH answers with a bare row that lacks parentPolicy, childPolicies
  // and appliesTo).
  const refreshPolicy = useCallback(async (forId?: string) => {
    const target = forId ?? id;
    if (!target) return;
    const req = ++policyReq.current;
    try {
      const response = await fetchWithAuth(`/configuration-policies/${target}`);
      if (response.status === 403 || response.status === 404) {
        const refusal = loadErrorFromStatus(response.status, await response.json().catch(() => undefined));
        if (req !== policyReq.current || !refusal) return;
        // Asked now, not when the read began. A refusal can pass (an address
        // allowlist while a VPN is down), so it never costs unsaved work.
        if (featureDirtyRef.current || detailsDirtyRef.current || appliesToDirtyRef.current) {
          setRereadRefusal(refusal);
          setPolicy((prev) => (prev ? { ...prev, appliesTo: undefined } : prev));
        } else {
          setRereadRefusal(null);
          setStatus(refusal);
        }
        return;
      }
      if (!response.ok) throw new Error(`${response.status}`);
      const data = await response.json();
      if (req !== policyReq.current) return;
      setPolicy(data);
      setRereadRefusal(null);
      // An earlier re-read may have been refused.
      setStatus("ready");
    } catch {
      if (req !== policyReq.current) return;
      // Where the policy applies may have changed, so the summary on screen
      // can no longer be trusted: show it as unknown rather than keep a claim
      // (e.g. "Not applied") that may now be false, and say so.
      setPolicy((prev) => (prev ? { ...prev, appliesTo: undefined } : prev));
      showToast({
        type: "warning",
        message: i18n.t(
          "policies:configurationPolicies.configPolicyDetailPage.refreshAppliesToFailed",
        ),
      });
    }
  }, [id]);
  const refreshPolicyRef = useRef(refreshPolicy);
  refreshPolicyRef.current = refreshPolicy;
  const closeAppliesTo = useCallback(() => {
    setAppliesToOpen(false);
    // The drawer closes on a clean draft, or on Cancel of an activation.
    setAppliesToDirty(false);
    void refreshPolicy();
  }, [refreshPolicy, setAppliesToDirty]);
  // Only the newest read may set the count: a slow first read must not land
  // over the one taken after an Apply.
  const reachReq = useRef(0);
  const loadReach = useCallback(async (forId?: string) => {
    const target = forId ?? id;
    if (!target) return;
    const req = ++reachReq.current;
    try {
      const next = await fetchPolicyReach(target);
      if (req !== reachReq.current) return;
      setReach(next);
      setReachFailed(next === null);
    } catch (err) {
      console.warn("[configuration policies] reach read failed", err);
      if (req !== reachReq.current) return;
      setReach(null);
      setReachFailed(true);
    }
  }, [id]);
  useEffect(() => {
    void loadReach();
  }, [loadReach]);
  // Retry at either of the two counts reads every one that failed.
  const readCountsAgain = useCallback(
    () => Promise.all([reachFailed && loadReach(), precedenceFailed && reloadPrecedence()]),
    [reachFailed, precedenceFailed, loadReach, reloadPrecedence],
  );
  // An Apply committed: re-read where the policy applies and its count. The
  // drawer stays open on the reloaded draft.
  const handleApplied = useCallback(() => {
    // The old count describes the targets before the Apply: drop it until the
    // new read answers, so nothing (e.g. a "0 matching" warning) uses it.
    setReach(null);
    void refreshPolicy();
    void loadReach();
    reloadPrecedence();
  }, [refreshPolicy, loadReach, reloadPrecedence]);
  const policyOrgId = current?.orgId ?? null;
  const policyOrgName =
    current?.orgName ?? (policyOrgId ? (organizations.find((o) => o.id === policyOrgId)?.name ?? null) : null);
  const appliesToOwner = useMemo<PickerOwner>(
    () => (!mspManaged && policyOrgId ? { kind: "org", orgId: policyOrgId, orgName: policyOrgName } : { kind: "msp" }),
    [mspManaged, policyOrgId, policyOrgName],
  );
  // The switcher's organization, offered first (never pre-selected) in the picker.
  const suggestedOrg = useMemo(
    () => (currentOrgId ? { id: currentOrgId, name: organizations.find((o) => o.id === currentOrgId)?.name ?? currentOrgId } : null),
    [currentOrgId, organizations],
  );
  const fetchFeatureLinks = useCallback(async (target = policyId) => {
    if (!target) return;
    try {
      const response = await fetchWithAuth(
        `/configuration-policies/${target}/features`,
      );
      if (!response.ok) {
        const errBody = await response.json().catch(() => null);
        throw new Error(
          extractApiError(
            errBody,
            i18n.t(
              "policies:configurationPolicies.configPolicyDetailPage.failedToFetchFeatures",
            ),
          ),
        );
      }
      const data = await response.json();
      setFeatureLinks(Array.isArray(data.data) ? data.data : []);
    } catch {
      // silent — feature links already loaded from policy fetch
    }
  }, [policyId]);
  useEffect(() => {
    fetchPolicy();
  }, [fetchPolicy]);
  // Fetch feature links eagerly on mount
  useEffect(() => {
    fetchFeatureLinks();
  }, [fetchFeatureLinks]);
  const handleDetailsSaved = useCallback(
    (next: PolicyDetails) => {
      // The save succeeded: show it now, even if the re-read below fails.
      setPolicy((prev) =>
        prev ? { ...prev, name: next.name, description: next.description || undefined } : prev,
      );
      setDetailsOpen(false);
      setDetailsDirty(false);
      void refreshPolicy();
    },
    [refreshPolicy, setDetailsDirty],
  );
  // Activate / Deactivate / Archive / Restore committed (#12470). The PATCH
  // answers with a bare row, so show the new status now and re-read the rest.
  const handleStatusChanged = useCallback(
    (next: PolicyStatus) => {
      setPolicy((prev) => (prev ? { ...prev, status: next } : prev));
      void refreshPolicy();
      // An inactive policy wins no feature: re-count who it outranks.
      reloadPrecedence();
    },
    [refreshPolicy, reloadPrecedence],
  );
  // What every feature's Save, Remove and Reset state (#12470): the reach,
  // and the parent an inherited feature comes from.
  const policyStatus = current?.status;
  const childPolicyCount = current?.childPolicies?.length ?? 0;
  const parentSummary = current?.parentPolicy ?? null;
  const featurePolicyInfo = useMemo<FeaturePolicyInfo | null>(
    () =>
      policyStatus
        ? {
            reach: { status: policyStatus, reach, childPolicyCount },
            onReadReachAgain: reachFailed ? readCountsAgain : undefined,
            mspManaged,
            parent: parentSummary
              ? {
                  name: parentSummary.name,
                  href: canOpenParent ? `/configuration-policies/${parentSummary.id}` : null,
                }
              : null,
          }
        : null,
    [policyStatus, reach, reachFailed, readCountsAgain, childPolicyCount, parentSummary, canOpenParent, mspManaged],
  );
  const handleLinkChanged = useCallback(
    (link: FeatureLink | null, featureType: FeatureType) => {
      setFeatureLinks((prev) => {
        if (link === null) {
          return prev.filter((l) => l.featureType !== featureType);
        }
        const idx = prev.findIndex((l) => l.featureType === featureType);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = link;
          return next;
        }
        return [...prev, link];
      });
      // A feature that failed on the first save is saved now.
      if (link) setFirstSaveFailed((prev) => (prev === featureType ? null : prev));
      // Creating a Backup link also attaches the built-in backup monitors
      // server-side (#13261): re-read the links so Monitors is not left Not
      // set, with its next save POSTing into a 409 (#13380).
      if (link && featureType === "backup") void fetchFeatureLinks(idRef.current);
      // The features in effect may have changed: re-count who wins them.
      reloadPrecedence();
    },
    [reloadPrecedence, fetchFeatureLinks],
  );
  // Activate needs an applies-to decision while the policy applies nowhere
  // (W03d C3). An unknown summary is not "applies nowhere".
  const summaryNow = current ? parseAppliesTo(current.appliesTo) : null;
  const needsDecision =
    createMode ||
    (!!current && current.status !== "active" && summaryNow !== null && appliesToState(summaryNow) === "not_applied");
  const openActivation = useCallback(() => {
    if (createMode && !draftApi.checkOwner()) return;
    setAppliesToMode({ kind: "activate", policyId: id ?? null });
    setAppliesToOpen(true);
  }, [createMode, draftApi.checkOwner, id]);
  const openEdit = useCallback(() => {
    setAppliesToMode({ kind: "edit" });
    setAppliesToOpen(true);
  }, []);
  const ensureForActivation = useCallback(
    (opts?: { successMessage?: string }) =>
      id ? Promise.resolve({ ok: true as const, id, created: false }) : draftApi.ensurePolicy(opts),
    [id, draftApi.ensurePolicy],
  );
  // #3381: Apply and Activate ask before a default-deny software allowlist reaches devices.
  const allowlist = useAllowlistConfirm();
  const activation = usePolicyActivation({
    confirmAllowlist: allowlist.confirm,
    ensurePolicy: ensureForActivation,
    onActivated: (pid) => {
      setAppliesToOpen(false);
      setAppliesToDirty(false);
      setPolicy((prev) => (prev ? { ...prev, status: "active" } : prev));
      setReach(null);
      void refreshPolicy(pid);
      void loadReach(pid);
      reloadPrecedence();
    },
    onAppliedOnly: (pid) => {
      void refreshPolicy(pid);
      void loadReach(pid);
    },
    onLeftInactive: (pid, created) => {
      setAppliesToOpen(false);
      setAppliesToDirty(false);
      if (created) void refreshPolicy(pid);
    },
  });
  // Breeze Defaults links here with `?feature=<type>` (W03d C1).
  useEffect(() => {
    if (!isCreatePage || typeof window === "undefined" || window.location.hash) return;
    const feature = new URLSearchParams(window.location.search).get("feature");
    if (feature && (FEATURE_TYPES as string[]).includes(feature)) goToSection(feature as FeatureType);
    // Mount only: the parameter is how the page was opened.
  }, []);
  const linkFor = (t: FeatureType) =>
    featureLinks.find((l) => l.featureType === t);
  // MSP-managed ("all organizations") policies carry orgId === null (#1724).
  // A fixed, small set of feature types are fundamentally org-scoped and the
  // API rejects them with a 400 on an MSP-managed policy — see
  // ORG_SCOPED_ONLY_FEATURE_TYPES in @breeze/shared, shared with
  // apps/api/src/routes/configurationPolicies/featureLinks.ts. Gate them here
  // so the page never offers an edit that can't be saved (#2101). `policy`
  // may still be null while the first read is in flight.
  const isPartnerWide = mspManaged;
  const isGatedFeature = (ft: FeatureType) =>
    isPartnerWide && ORG_SCOPED_ONLY_FEATURE_TYPES.has(ft);
  const { can } = usePermissions();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const stateActions = usePolicyStateActions({
    policyId: id,
    status: policyStatus,
    reach,
    childPolicyCount,
    readOnly,
    onChanged: handleStatusChanged,
    onActivateRequest: needsDecision ? openActivation : undefined,
  });
  usePageItemName(status === "ready" ? current?.name : undefined);
  const objectName = i18n.t("policies:policyRecord.object");
  const retry = () => {
    void fetchPolicy();
    void loadReach();
    reloadPrecedence();
  };

  const retryReread = async () => {
    setRereading(true);
    void loadReach();
    reloadPrecedence();
    await refreshPolicy();
    setRereading(false);
  };
  const drawerOpen = appliesToOpen && !readOnly;
  const rereadNotice = rereadRefusal && (
    <PolicyRereadNotice refusal={rereadRefusal} busy={rereading} onRetry={() => void retryReread()} />
  );

  // /new opened by address: every way to it is hidden from a role that may not
  // write policies, so the page says why instead of offering a form it cannot save.
  if (createMode && permissions && !can("devices", "write")) {
    return (
      <RecordState
        id=""
        object={objectName}
        home={{ href: POLICIES_HREF, label: i18n.t("policies:configurationPolicies.configPolicyDetailPage.backToList") }}
        copy={{ forbidden: i18n.t("policies:configurationPolicies.policyCreate.noPermission") }}
        status={{ kind: "forbidden" }}
        testId="config-policy-record"
      />
    );
  }

  // The page composes the shared record parts itself, where a record normally
  // mounts RecordPage: /new becomes the created policy's page in place, and the
  // open editor has to stay mounted across that change of header.
  if (status !== "ready" || !current) {
    return (
      <StateRegion label={objectName}>
        <RecordState
          id={id ?? ""}
          object={objectName}
          home={{ href: POLICIES_HREF, label: i18n.t("policies:configurationPolicies.configPolicyDetailPage.backToList") }}
          copy={{ errorTitle: i18n.t("policies:configurationPolicies.configPolicyDetailPage.failedToFetchPolicy") }}
          status={status}
          onRetry={retry}
          framed
          testId="config-policy-record"
        />
      </StateRegion>
    );
  }
  const shownFeature = shown === "compliance_status" ? null : shown;
  const sectionLabel = shownFeature
    ? configFeatureLabel(shownFeature)
    : i18n.t("policies:configurationPolicies.configPolicyDetailPage.complianceStatus");
  const renderGatedFeature = (ft: FeatureType) => (
    <UnavailableFeaturePanel
      featureType={ft}
      hasLink={!!linkFor(ft)}
      readOnly={readOnly}
      removing={removingGatedLink}
      removeError={gatedRemoveError ?? null}
      onRemove={async () => {
        const link = linkFor(ft);
        if (!link) return;
        const ok = await removeGatedLink(link.id);
        if (ok) handleLinkChanged(null, ft);
      }}
      onCopyToOrganization={canCopy ? () => setCopyOpen("organization") : undefined}
    />
  );
  return (
    <StateRegion label={current.name || objectName} className="space-y-6">
      {createMode ? (
        <div>
          <Breadcrumbs items={policyBreadcrumbs(current.name)} />
          <PolicyCreateHeader draft={draftApi} organizations={organizations} onActivate={openActivation} />
        </div>
      ) : (
        <RecordHeader
          kind="policy"
          id={id}
          record={current}
          spec={policyHeader({
            name: current.name,
            description: current.description,
            status: current.status,
            orgId: current.orgId,
            orgName: current.orgName,
            parentPolicy: current.parentPolicy,
            childPolicies: current.childPolicies ?? [],
            canOpenParent,
            readOnly,
            readOnlyReason: viewer.reason,
            onEditDetails: readOnly ? undefined : () => setDetailsOpen(true),
            stateActions: stateActions.actions,
            stateError: stateActions.error,
            showFixedNote: !readOnly,
            onCopy: canCopy ? () => setCopyOpen("source") : undefined,
            onDelete: readOnly ? undefined : () => setDeleteOpen(true),
          })}
          breadcrumbs={policyBreadcrumbs(current.name)}
          can={can}
          testId="config-policy-record"
        />
      )}
      {stateActions.dialog}
      {deleteOpen && !readOnly && id && (
        <DeletePolicyDialog
          policy={{ id, name: current.name, status: current.status }}
          onClose={() => setDeleteOpen(false)}
          onDeleted={() => {
            // What was typed here belonged to the policy that is gone: leaving does not ask about it.
            flushSync(() => {
              setFeatureDirty(false);
              setDetailsDirty(false);
              setDeleteOpen(false);
            });
            void navigateTo(POLICIES_HREF, { replace: true });
          }}
        />
      )}
      {/* The open drawer covers the page, so the notice is drawn in it. */}
      {!drawerOpen && rereadNotice}

      {createMode && draftParentFailed && (
        <p
          role="alert"
          data-testid="config-policy-parent-read-failed"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
        >
          {i18n.t("policies:configurationPolicies.policyCreate.parentReadFailed")}
        </p>
      )}

      {firstSaveFailed && (
        <p
          role="alert"
          data-testid="config-policy-first-save-failed"
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning"
        >
          {i18n.t("policies:configurationPolicies.policyCreate.firstSaveFailed", {
            feature: configFeatureLabel(firstSaveFailed),
          })}
        </p>
      )}

      {copyOpen && id && (
        <CopyPolicyDialog
          open
          onClose={() => setCopyOpen(null)}
          source={{ id, name: current.name, orgId: current.orgId, parentPolicyId: current.parentPolicyId ?? null }}
          organizations={organizations}
          currentOrgId={currentOrgId}
          creator={creatorKind(jwtClaims, canManagePartnerWide)}
          initialOwner={copyOpen === "organization" ? "organization" : undefined}
        />
      )}

      {detailsOpen && !readOnly && id && (
        <PolicyDetailsForm
          policyId={id}
          initial={{ name: current.name, description: current.description ?? "" }}
          onSaved={handleDetailsSaved}
          onCancel={() => setDetailsOpen(false)}
          onDirtyChange={setDetailsDirty}
        />
      )}

      {/* Where the policy applies: visible while any feature is open (#12306). */}
      <AppliesToStrip
        policyOrgId={current.orgId}
        summary={parseAppliesTo(current.appliesTo)}
        status={current.status}
        onEdit={readOnly ? undefined : createMode ? openActivation : openEdit}
        reach={reach}
      />

      {/* The feature rail replaces the tab strip; the open feature sits beside it. */}
      <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
        <FeatureRail
          activeKey={shown}
          ownLinks={featureLinks}
          parentLinks={parentFeatureLinks}
          isGated={isGatedFeature}
          dirtyKey={featureDirty ? shown : null}
          onNavigate={selectSection}
          precedence={precedence}
        />
        <section
          aria-label={sectionLabel}
          data-testid="config-policy-feature-panel"
          className="min-w-0 space-y-6"
        >
          <PolicyCreateContext.Provider value={createApi}>
          <FeatureDirtyReporterContext.Provider value={setFeatureDirty}>
          <FeatureReadOnlyContext.Provider value={readOnly}>
          <FeaturePolicyContext.Provider value={featurePolicyInfo}>
            {shownFeature &&
              (isGatedFeature(shownFeature) ? (
                renderGatedFeature(shownFeature)
              ) : (
                <>
                <OutrankedLine
                  policyOrgId={current.orgId}
                  featureType={shownFeature}
                  state={featureState(
                    linkFor(shownFeature),
                    parentFeatureLinks.find((l) => l.featureType === shownFeature),
                    false,
                  )}
                  precedence={precedence}
                  onReadAgain={precedenceFailed ? readCountsAgain : undefined}
                />
                <FeatureExecutionContext.Provider
                  value={{
                    featureType: shownFeature,
                    featureTypesOn: [...featureLinks, ...parentFeatureLinks].map((link) => link.featureType),
                    execution: reach?.execution,
                  }}
                >
                <PolicyFeatureEditor
                  featureType={shownFeature}
                  policyId={id ?? ""}
                  featureLinks={featureLinks}
                  parentFeatureLinks={parentFeatureLinks}
                  linkedPolicyId={linkedPolicyId}
                  orgId={current.orgId}
                  partnerId={current.partnerId}
                  onLinkChanged={handleLinkChanged}
                />
                </FeatureExecutionContext.Provider>
                </>
              ))}
          </FeaturePolicyContext.Provider>
          </FeatureReadOnlyContext.Provider>
          </FeatureDirtyReporterContext.Provider>
          </PolicyCreateContext.Provider>
          {/* Compliance Status: read-only results; the `compliance` feature is the rule editor. */}
          {shown === "compliance_status" && id && policy && (
            <ComplianceStatusTab policyId={id} />
          )}
        </section>
      </div>

      {allowlist.dialog}

      {/* Leaving a feature with unsaved changes asks first (#12469). */}
      <ConfirmDialog
        open={pendingSwitch !== null}
        onClose={() => setPendingSwitch(null)}
        onConfirm={discardAndSwitch}
        title={i18n.t("policies:configurationPolicies.configPolicyDetailPage.discardChangesTitle")}
        message={i18n.t("policies:configurationPolicies.configPolicyDetailPage.discardChangesMessage", {
          feature: sectionLabel,
        })}
        confirmLabel={i18n.t("policies:configurationPolicies.configPolicyDetailPage.discardChanges")}
        cancelLabel={i18n.t("policies:configurationPolicies.configPolicyDetailPage.stayOnFeature")}
        variant="warning"
        confirmTestId="config-policy-discard-confirm"
      />

      {/* The one applies-to editor, in a drawer so the feature stays in view
          (#12467). It stages changes and commits them with one Apply; while
          the draft is dirty the drawer will not close. A read-only viewer has
          no Edit, and `#assignments` does not open it for them. */}
      <Drawer
        open={drawerOpen}
        onClose={closeAppliesTo}
        title={
          appliesToMode.kind === "activate"
            ? i18n.t("policies:configurationPolicies.activation.drawerTitle")
            : i18n.t("policies:configurationPolicies.configPolicyDetailPage.appliesToDrawerTitle")
        }
        width="max-w-2xl"
        dataTestId="config-policy-applies-to-drawer"
        // Closing the activation drawer writes nothing: it is Cancel.
        closeDisabled={appliesToDirty && appliesToMode.kind === "edit"}
        closeDisabledReason={i18n.t(
          "policies:configurationPolicies.configPolicyDetailPage.appliesToCloseBlocked",
        )}
      >
        <StateRegion
          label={i18n.t("policies:configurationPolicies.configPolicyDetailPage.appliesToDrawerTitle")}
          // Hands the drawer's height on: the panel scrolls above its Apply row.
          className="flex min-h-0 flex-1 flex-col"
        >
          {rereadNotice && <div className="px-5 pt-4">{rereadNotice}</div>}
          {!readOnly && appliesToMode.kind === "activate" && (
            <AppliesToPanel
              key="activate"
              policyId={appliesToMode.policyId}
              owner={appliesToOwner}
              summary={parseAppliesTo(current.appliesTo)}
              reach={reach}
              onDirtyChange={setAppliesToDirty}
              onApplied={handleApplied}
              activation={activation}
              suggestedOrg={suggestedOrg}
            />
          )}
          {id && !readOnly && appliesToMode.kind === "edit" && (
            <AppliesToPanel
              key="edit"
              policyId={id}
              owner={appliesToOwner}
              summary={parseAppliesTo(current.appliesTo)}
              reach={reach}
              onDirtyChange={setAppliesToDirty}
              onApplied={handleApplied}
              // An inactive policy reaches nothing until Activate, which asks then.
              beforeApply={policyStatus !== "active" ? undefined : async (payload) =>
                allowlist.confirm({
                  softwarePolicyId: await readPolicySoftwareLink(id),
                  readImpact: () => readAddedImpact(id, payload),
                  confirmLabel: i18n.t("policies:configurationPolicies.appliesToPanel.applyButton"),
                })
              }
              suggestedOrg={suggestedOrg}
            />
          )}
        </StateRegion>
      </Drawer>
    </StateRegion>
  );
}
