import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Download, Copy, Loader2, Check, Link } from "lucide-react";
import { Dialog } from "../shared/Dialog";
import { showToast } from "../shared/Toast";
import { fetchWithAuth, useAuthStore } from "../../stores/auth";
import AddDeviceArrivals from "./AddDeviceArrivals";
import { useAddDeviceTarget } from "./useAddDeviceTarget";
import type { DeviceLiveSource } from "./list/DeviceListView";
import { formatDateTime } from "@/lib/dateTimeFormat";
import {
  fallbackInstallerFilename,
  filenameFromContentDisposition,
} from "@/lib/downloadFilename";
import { buildInstallCommands } from "@/lib/installCommands";
import { navigateTo } from "@/lib/navigation";
import { dispatchTrustDenied, isTrustDenial } from "@/lib/trustProbation";
import {
  currentRememberEpoch,
  forgetEnrollmentArtifact,
  forgetSiteEnrollmentArtifacts,
  readRememberedEnrollmentArtifacts,
  rememberCliToken,
  rememberInstallerLink,
} from "@/lib/rememberedEnrollmentArtifacts";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import {
  clampTtlToOfferableOption,
  enrollmentTtlOptionsIncluding,
  ENROLLMENT_TTL_I18N_KEYS,
  MAX_BOOTSTRAP_TOKEN_TTL_MINUTES,
  MAX_ENROLLMENT_TTL_MINUTES,
  PRODUCT_DEFAULT_ENROLLMENT_DEVICE_COUNT,
  PRODUCT_DEFAULT_ENROLLMENT_TTL_MINUTES,
} from "@breeze/shared";

function detectUserOS(): "windows" | "macos" | "linux" {
  if (typeof navigator === "undefined") return "linux";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac")) return "macos";
  return "linux";
}

/**
 * Pull a human-readable message out of an API error body. Handles three
 * shapes: a plain `{ error: string }` / `{ message: string }` (the shared
 * zValidator wrapper emits string-first bodies since #2201), and the
 * legacy pre-#2201 @hono/zod-validator 400 shape
 * `{ error: { issues: [{ message }] } }` (where `error` is a serialized
 * ZodError, not a string) — kept defensively for older deployed APIs.
 * Without the last case, validation failures against those collapse to a
 * bare status code — see PR #739 review.
 */
// Asks an artifact route to delete a freshly minted parent key when it does
// not produce the artifact (#7217). Never sent for a reused parent (#7345).
const DISCARD_ON_FAILURE = "discardKeyOnFailure=1";

function extractApiError(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const b = body as { message?: unknown; error?: unknown };
  if (typeof b.message === "string" && b.message) return b.message;
  if (typeof b.error === "string" && b.error) return b.error;
  const errObj = b.error as
    | {
        issues?: Array<{ message?: unknown }>;
        name?: unknown;
        message?: unknown;
      }
    | undefined;
  let issues = errObj?.issues;
  // zod v4: ZodError.issues is non-enumerable, so JSON.stringify buries the
  // issues array inside error.message — recover it.
  if (
    !issues &&
    errObj?.name === "ZodError" &&
    typeof errObj.message === "string"
  ) {
    try {
      const parsed = JSON.parse(errObj.message);
      if (Array.isArray(parsed)) issues = parsed;
    } catch {
      /* message wasn't a JSON issues array */
    }
  }
  const zodIssue = issues?.[0]?.message;
  if (typeof zodIssue === "string" && zodIssue) return zodIssue;
  return "";
}

/**
 * The sentence for a refusal because the partner is not verified yet or is
 * under review; null for any other body. Also opens the page's own notice
 * (what is missing, request a review), which stands behind this window.
 */
function trustDenialMessage(body: unknown): string | null {
  if (!isTrustDenial(body)) return null;
  const why =
    body.error === "TRUST_RESTRICTED"
      ? i18n.t("devices:addDeviceModal.trustRestricted")
      : i18n.t("devices:addDeviceModal.trustProbation");
  return dispatchTrustDenied(body)
    ? `${why} ${i18n.t("devices:addDeviceModal.trustSeeNotice")}`
    : why;
}

/**
 * Render a CLI onboarding token's expiry as friendly relative text (#1108).
 * Falls back to the absolute local time for windows beyond a day so the copy
 * never silently claims "24 hours" when the real TTL differs.
 */
function formatTokenExpiry(iso: string): string {
  const expiresMs = new Date(iso).getTime();
  if (!Number.isFinite(expiresMs)) return "after a short period";
  const diffMinutes = Math.round((expiresMs - Date.now()) / 60000);
  if (diffMinutes <= 0) return "shortly";
  if (diffMinutes < 60)
    return i18n.t("devices:addDeviceModal.expiryMinutes", {
      count: diffMinutes,
    });
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 48)
    return i18n.t("devices:addDeviceModal.expiryHours", { count: diffHours });
  return `on ${formatDateTime(expiresMs)}`;
}

// setTimeout overflows above 2^31-1 ms (about 24.8 days) and fires at once, and
// a CLI token can live for a year. Nobody holds this modal open that long, so an
// expiry further out than this simply gets no timer.
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Runs `onExpire` when `expiresAt` passes. Null means nothing is on screen. */
function useExpiryTimer(expiresAt: string | null, onExpire: () => void) {
  const latestOnExpire = useRef(onExpire);
  latestOnExpire.current = onExpire;
  useEffect(() => {
    if (!expiresAt) return;
    const delay = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(delay) || delay > MAX_TIMEOUT_MS) return;
    const timer = setTimeout(() => latestOnExpire.current(), Math.max(delay, 0));
    return () => clearTimeout(timer);
  }, [expiresAt]);
}

/**
 * Asks the server whether a remembered link's or CLI token's child key can still be used
 * (#10923). Mirrors two of the public download route's 410 rules: past its
 * expiry, or usage_count at max_usage. Not the third: a key inside
 * INSTALLER_PARENT_MIN_REMAINING_SECONDS of expiry reads as usable here and
 * still 410s. "unknown" means the check itself failed, which says nothing about
 * the key.
 */
async function checkRememberedChildKey(
  childKeyId: string,
): Promise<
  | { status: "usable"; remainingUses: number | null }
  | { status: "unusable" }
  | { status: "unknown" }
> {
  try {
    const res = await fetchWithAuth(`/enrollment-keys/${childKeyId}`);
    if (res.status === 404) return { status: "unusable" };
    if (!res.ok) {
      console.warn("[AddDeviceModal] could not check a remembered child key", {
        childKeyId,
        status: res.status,
      });
      return { status: "unknown" };
    }
    const key = (await res.json()) as {
      expiresAt?: string | null;
      maxUsage?: number | null;
      usageCount?: number;
    };
    if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) {
      return { status: "unusable" };
    }
    if (typeof key.maxUsage !== "number") {
      return { status: "usable", remainingUses: null };
    }
    const remainingUses = key.maxUsage - (key.usageCount ?? 0);
    return remainingUses > 0
      ? { status: "usable", remainingUses }
      : { status: "unusable" };
  } catch (err) {
    console.warn("[AddDeviceModal] could not check a remembered child key", {
      childKeyId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: "unknown" };
  }
}

interface AddDeviceModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** The site to select when the dialog opens (a site record's Add device); the first site when absent or not in the organization. */
  initialSiteId?: string | null;
  /** The page's device events; the window names the devices that enroll while it is open. */
  liveEvents?: DeviceLiveSource;
}

export default function AddDeviceModal({
  isOpen,
  onClose,
  initialSiteId,
  liveEvents,
}: AddDeviceModalProps) {
  const { t } = useTranslation("devices");
  const userOS = detectUserOS();
  // #4018: the MFA_REQUIRED copy below tells the user to set MFA up in their
  // profile and sign in again. For an SSO-provisioned account that is a dead
  // end — it has no password, and the profile enrollment flow demands one — so
  // those users get copy that names the road they can actually take.
  //
  // `hasPassword` is populated by GET /users/me (routes/users.ts), which is
  // what the auth store hydrates from on the SSO bootstrap and on every login
  // refresh. Compared with `=== false` on purpose: absent means UNKNOWN (a
  // session persisted before the field existed), and unknown must keep the
  // original copy rather than assume passwordless.
  const isSsoOnlyAccount = useAuthStore((s) => s.user?.hasPassword) === false;
  const userId = useAuthStore((s) => s.user?.id);
  // Sites are fetched lazily now (the switcher no longer preloads them), so the
  // modal has to distinguish "still loading", "load failed", and "genuinely no
  // sites" — otherwise a failed fetch looks identical to an unconfigured org and
  // nudges the user to create a duplicate site.
  const target = useAddDeviceTarget(isOpen);
  const {
    orgId: targetOrgId,
    sites: orgSites,
    loading: sitesLoading,
    failed: sitesError,
    enrollmentDefaults,
    orgIdOverride,
  } = target;

  // The partner/org enrollment defaults ride along on the sites response
  // (#2776); until that resolves — or if the API soft-failed the settings read
  // — fall back to the product defaults and the global ceiling, which is
  // exactly the behaviour this modal had before defaults existed.
  const defaultTtlMinutes =
    enrollmentDefaults?.ttlMinutes ?? PRODUCT_DEFAULT_ENROLLMENT_TTL_MINUTES;
  const defaultDeviceCount =
    enrollmentDefaults?.deviceCount ?? PRODUCT_DEFAULT_ENROLLMENT_DEVICE_COUNT;
  const maxTtlMinutes =
    enrollmentDefaults?.maxTtlMinutes ?? MAX_ENROLLMENT_TTL_MINUTES;
  // The installer tab mints a credential embedded in the downloaded installer
  // (and sizes the shared link), which the installer routes hold to 30 days:
  // they 400 an explicit ttlMinutes above MAX_BOOTSTRAP_TOKEN_TTL_MINUTES. So
  // its picker is bounded by that as well as the partner cap. The CLI tab
  // mints an enrollment key and keeps the partner cap alone.
  const installerMaxTtlMinutes = Math.min(
    maxTtlMinutes,
    MAX_BOOTSTRAP_TOKEN_TTL_MINUTES,
  );
  // ONE option set for both tabs and both settings editors, filtered to what
  // the partner cap actually permits. Offering a longer lifetime than the
  // server will mint is the silent-discard defect this work removes: the mint
  // routes 400 an over-cap ttlMinutes outright.
  //
  // The per-tab option lists live below, next to the state they depend on.
  // Canonical options carry a `devices` namespace key shared with both settings
  // editors. A cap set below every canonical option (API-only — the partner UI
  // offers canonical values) surfaces as the raw cap, labelled with the existing
  // pluralised minutes string rather than a new key in seven locales.
  const ttlOptionLabel = (minutes: number): string =>
    ENROLLMENT_TTL_I18N_KEYS[minutes]
      ? t(/* i18n-dynamic */ ENROLLMENT_TTL_I18N_KEYS[minutes])
      : t("addDeviceModal.expiryMinutes", { count: minutes });

  // Tab state
  const [activeTab, setActiveTab] = useState<"installer" | "cli">(
    userOS === "linux" ? "cli" : "installer",
  );

  // Installer tab state
  const [selectedPlatform, setSelectedPlatform] = useState<"windows" | "macos">(
    userOS === "macos" ? "macos" : "windows",
  );
  const [selectedSiteId, setSelectedSiteId] = useState("");
  const [deviceCount, setDeviceCount] = useState(defaultDeviceCount);
  // Lifetime of the installer / shared link the admin distributes. Sent to
  // the child-key mint routes (installer download + installer-link), where
  // the server resolves it to a fresh absolute expiry measured from mint
  // time — not the transient parent key. Seeded from the partner/org resolved
  // default and bounded by the partner cap (`maxEnrollmentLinkTtlMinutes`,
  // shipped in #2776 — see services/enrollmentDefaults.ts) and by the 30-day
  // installer maximum (`installerMaxTtlMinutes` above).
  //
  // "Never expires" stays deliberately unimplemented, and is NOT merely a UI
  // omission: `installer_bootstrap_tokens.expires_at` is NOT NULL with a
  // CHECK (expires_at > created_at). Offering it needs a migration to relax
  // both, plus null-handling through issuance
  // (services/installerBootstrapTokenIssuance.ts), the consume path, the
  // enrollment-key cleanup job (which sweeps on expires_at), and every expiry
  // renderer here. A cap-exempt, never-expiring installer credential is also a
  // policy decision, not just a schema one.
  const [ttlMinutes, setTtlMinutes] = useState<number>(defaultTtlMinutes);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string>();
  const [downloadSuccess, setDownloadSuccess] = useState(false);

  // Generate link state
  const [generatedLink, setGeneratedLink] = useState("");
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState<string>();
  const [linkCopied, setLinkCopied] = useState(false);
  // What the server reported about the link on screen. `restored` marks one
  // read back from storage rather than minted by this click (#10923).
  const [linkDetails, setLinkDetails] = useState<{
    expiresAt: string | null;
    maxUsage: number | null;
    platform: "windows" | "macos";
    restored: boolean;
  } | null>(null);

  // CLI tab state. The token is minted only when the operator clicks
  // Generate (#7035) — never on tab open — because every mint is a live,
  // multi-use enrollment key that outlives this modal.
  const [onboardingToken, setOnboardingToken] = useState("");
  // Site the displayed token is bound to, as echoed by the server (#7035).
  const [tokenSiteId, setTokenSiteId] = useState<string | null>(null);
  const [enrollmentSecret, setEnrollmentSecret] = useState("");
  // Server URL agents enroll against, as the API reports it at runtime
  // (#8120). Empty when the server sent none.
  const [tokenServerUrl, setTokenServerUrl] = useState("");
  const [tokenLoading, setTokenLoading] = useState(false);
  const [tokenError, setTokenError] = useState<string>();
  const [tokenCopied, setTokenCopied] = useState(false);
  // True when the token on screen was read back from storage (#10923).
  const [tokenRestored, setTokenRestored] = useState(false);
  // True when a restored token's key was checked against the server (#11116).
  const [tokenVerified, setTokenVerified] = useState(false);
  // #1108: how many machines this CLI token may enroll, and its real expiry,
  // both reported by the server so the UI never advertises a stale single-use
  // token as good for the whole fleet.
  const [cliDeviceCount, setCliDeviceCount] = useState(defaultDeviceCount);
  // Independent of the installer tab's ttlMinutes. Both seed from the SAME
  // resolved default (#2776), but the CLI command is typically pasted into a
  // GPO/imaging script that runs later while an installer is hand-carried, so
  // the two are kept as separate state: retuning one tab's expiry must never
  // move the other's.
  const [cliTtlMinutes, setCliTtlMinutes] = useState<number>(defaultTtlMinutes);
  // Each tab renders its own option list, passing its OWN current value so a
  // non-canonical one (an API-set default of, say, 20000 under a 43200 cap) is
  // rendered as its own option. Without that the <select> matches nothing, the
  // browser displays the first option ("1 hour") and the download URL still
  // carries 20000 — display and submission disagreeing, which is the very
  // defect this task removes. Over-cap values cannot reach here: both are
  // folded down by the clamp effect below before any render uses them.
  //
  // Declared after the state they read, not up with `maxTtlMinutes` — a
  // useMemo body runs during render, so referencing `ttlMinutes` above its
  // `useState` would hit the temporal dead zone.
  const ttlOptions = useMemo(
    () => enrollmentTtlOptionsIncluding(installerMaxTtlMinutes, ttlMinutes),
    [installerMaxTtlMinutes, ttlMinutes],
  );
  const cliTtlOptions = useMemo(
    () => enrollmentTtlOptionsIncluding(maxTtlMinutes, cliTtlMinutes),
    [maxTtlMinutes, cliTtlMinutes],
  );
  const [tokenMaxUsage, setTokenMaxUsage] = useState<number | null>(null);
  const [tokenExpiresAt, setTokenExpiresAt] = useState<string | null>(null);
  const [selectedOS, setSelectedOS] = useState<"windows" | "macos" | "linux">(
    userOS,
  );
  const [sha256s, setSha256s] = useState<Record<string, string>>({});

  // Fetch published SHA256SUMS so users can verify uninstall scripts before running
  useEffect(() => {
    fetch("/scripts/SHA256SUMS")
      .then((r) => r.text())
      .then((t) => {
        const map: Record<string, string> = {};
        for (const line of t.trim().split("\n")) {
          const [hash, name] = line.split(/\s+/, 2);
          if (hash && name) map[name] = hash;
        }
        setSha256s(map);
      })
      .catch((err) => {
        console.warn("[AddDeviceModal] Failed to load SHA256SUMS:", err);
      });
  }, []);

  // Initialize site selection
  useEffect(() => {
    // Cleared on close so a reopen never reads the last site's remembered
    // entries for the one commit before this picks the first site (#10923).
    if (!isOpen) {
      setSelectedSiteId("");
      return;
    }
    // No sites (another organization's are being read): no site of the former one stays selected.
    setSelectedSiteId((orgSites.find((site) => site.id === initialSiteId) ?? orgSites[0])?.id ?? "");
  }, [isOpen, orgSites, initialSiteId]);

  // Reset state when modal opens
  useEffect(() => {
    if (isOpen) {
      setDownloadError(undefined);
      setDownloadSuccess(false);
      // deviceCount / ttlMinutes / cliDeviceCount / cliTtlMinutes are reset by
      // the seeding effect below instead — they come from the resolved
      // partner/org defaults, which may still be in flight when this runs. The
      // token and link are reset by the remembered-artifacts effect below.
    }
  }, [isOpen]);

  // Seed the pickers from the resolved partner/org defaults (#2776). Separate
  // from the reset effect above because the defaults arrive asynchronously with
  // the sites response, so this must re-seed once they land instead of leaving
  // the operator on the product fallback. Keeping it out of the reset effect
  // also stops a late arrival from clearing a CLI token that already exists.
  //
  // The dep array keys on the three PRIMITIVE values, not the
  // `enrollmentDefaults` object: Zustand hands back a fresh object on every
  // sites fetch, so an object dep would let any unrelated refetch re-seed over
  // an edit the operator had already made. Keying on numbers makes a refetch
  // carrying identical values a no-op.
  //
  // Both tabs seed from the SAME default but into their own state, so a later
  // edit on one tab never follows through to the other.
  useEffect(() => {
    if (!isOpen) return;
    setDeviceCount(defaultDeviceCount);
    setCliDeviceCount(defaultDeviceCount);
    setTtlMinutes(clampTtlToOfferableOption(defaultTtlMinutes, installerMaxTtlMinutes));
    setCliTtlMinutes(clampTtlToOfferableOption(defaultTtlMinutes, maxTtlMinutes));
  }, [isOpen, defaultTtlMinutes, defaultDeviceCount, maxTtlMinutes, installerMaxTtlMinutes]);

  // Belt-and-braces against a stale selection outliving a cap change: if the
  // cap tightens under a value the operator already picked (or a resolved
  // default lands above it), fold it down to the largest still-offerable
  // option rather than posting a ttlMinutes the mint routes will 400.
  useEffect(() => {
    setTtlMinutes((prev) => clampTtlToOfferableOption(prev, installerMaxTtlMinutes));
    setCliTtlMinutes((prev) => clampTtlToOfferableOption(prev, maxTtlMinutes));
  }, [maxTtlMinutes, installerMaxTtlMinutes]);

  // Guards against overlapping CLI token fetches (a fast double-click on
  // Generate, or Generate racing the error-state Retry). A ref, not state, so
  // the check is synchronous and never stale inside the useCallback. Without it
  // two in-flight POSTs could resolve out of order and display a token whose
  // real maxUsage disagrees with the UI — the exact defect #1108 fixes.
  const cliFetchInFlight = useRef(false);

  // #7422: "copied" reset timers — cleared on reschedule and unmount so they
  // never set state after the component (or jsdom) is gone.
  const linkCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tokenCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (linkCopiedTimer.current) clearTimeout(linkCopiedTimer.current);
      if (tokenCopiedTimer.current) clearTimeout(tokenCopiedTimer.current);
    },
    [],
  );

  // Bumped whenever what the modal shows is replaced: a reopen, a site change,
  // or a new Generate. A request that resolves under an older value belongs to
  // a screen that is gone, so it neither displays nor stores anything (#10923).
  const cliDisplayGeneration = useRef(0);
  const linkDisplayGeneration = useRef(0);
  const downloadDisplayGeneration = useRef(0);
  // An unmounted modal (sign-out navigates away) shows nothing: anything still
  // in flight resolves into a screen that is gone.
  useEffect(
    () => () => {
      cliDisplayGeneration.current += 1;
      linkDisplayGeneration.current += 1;
      downloadDisplayGeneration.current += 1;
    },
    [],
  );

  const clearCliToken = useCallback(() => {
    setOnboardingToken("");
    setTokenSiteId(null);
    setEnrollmentSecret("");
    setTokenServerUrl("");
    setTokenMaxUsage(null);
    setTokenExpiresAt(null);
    setTokenRestored(false);
    setTokenVerified(false);
    setTokenCopied(false);
  }, []);

  const clearLink = useCallback(() => {
    setGeneratedLink("");
    setLinkDetails(null);
    setLinkCopied(false);
  }, []);

  // #10923: on every open and site change, show what this site already has
  // instead of an empty Generate state. A link is checked with the server before
  // it is shown, and so is a CLI token whose mint returned a key id (#11116). A
  // token from an API that predates the id stands on its stored expiry and its
  // copy says it may be used up.
  useEffect(() => {
    const cliGeneration = ++cliDisplayGeneration.current;
    const linkGeneration = ++linkDisplayGeneration.current;
    downloadDisplayGeneration.current += 1;
    if (!isOpen) return;

    setTokenError(undefined);
    setLinkError(undefined);
    setDownloadError(undefined);
    setDownloadSuccess(false);
    clearCliToken();
    clearLink();
    if (!userId || !selectedSiteId) return;

    const { cli, link } = readRememberedEnrollmentArtifacts(userId, selectedSiteId);
    if (cli) {
      const showCli = (verified: boolean, remainingUses: number | null) => {
        setOnboardingToken(cli.value);
        setTokenSiteId(selectedSiteId);
        setEnrollmentSecret(cli.enrollmentSecret ?? "");
        setTokenServerUrl(cli.serverUrl ?? "");
        setTokenMaxUsage(remainingUses ?? cli.maxUsage);
        setTokenExpiresAt(cli.expiresAt);
        setTokenRestored(true);
        setTokenVerified(verified);
      };
      if (cli.childKeyId) {
        // #11116: hidden until the key check answers, like a remembered link.
        // A token minted by an API that predates the key id has none and falls
        // back to the stored expiry, with copy that says it may be used up.
        void checkRememberedChildKey(cli.childKeyId).then((check) => {
          if (cliGeneration !== cliDisplayGeneration.current) return;
          if (check.status === "unusable") {
            forgetEnrollmentArtifact(userId, selectedSiteId, "cli");
            return;
          }
          if (check.status === "unknown") return;
          showCli(true, check.remainingUses);
        });
      } else {
        showCli(false, null);
      }
    }
    if (!link) return;

    void checkRememberedChildKey(link.childKeyId).then((check) => {
      if (linkGeneration !== linkDisplayGeneration.current) return;
      if (check.status === "unusable") {
        forgetEnrollmentArtifact(userId, selectedSiteId, "link");
        return;
      }
      // A failed check proves nothing about the key: keep it for the next open,
      // but do not present a link nobody could vouch for.
      if (check.status === "unknown") return;
      setGeneratedLink(link.value);
      setLinkDetails({
        expiresAt: link.expiresAt,
        maxUsage: check.remainingUses ?? link.maxUsage,
        platform: link.platform,
        restored: true,
      });
    });
  }, [isOpen, selectedSiteId, userId, clearCliToken, clearLink]);

  useExpiryTimer(isOpen && onboardingToken ? tokenExpiresAt : null, () => {
    if (userId && tokenSiteId) {
      forgetEnrollmentArtifact(userId, tokenSiteId, "cli");
    }
    clearCliToken();
  });

  useExpiryTimer(
    isOpen && generatedLink ? (linkDetails?.expiresAt ?? null) : null,
    () => {
      if (userId && selectedSiteId) {
        forgetEnrollmentArtifact(userId, selectedSiteId, "link");
      }
      clearLink();
    },
  );

  // Mint a CLI onboarding token for `count` machines (#1108) on `siteId`
  // (#7035). Only ever called from an explicit operator click (Generate /
  // Generate new token / Retry), so it self-guards against concurrent runs
  // only. The inline token-area error UI (incl. the MFA_REQUIRED banner) is
  // the outcome surface here, which is why this is not wrapped in runAction.
  const initializeCli = useCallback(async (count: number, ttlMinutes: number, siteId: string) => {
    if (!siteId || cliFetchInFlight.current) return;
    cliFetchInFlight.current = true;
    const generation = ++cliDisplayGeneration.current;
    const epoch = currentRememberEpoch();
    const showTokenError = (message: string) => {
      if (generation === cliDisplayGeneration.current) setTokenError(message);
    };
    setTokenLoading(true);
    clearCliToken();
    setTokenError(undefined);
    // The operator asked to replace it, so it goes now, whether or not the new
    // mint succeeds (#10923).
    if (userId) forgetEnrollmentArtifact(userId, siteId, "cli");

    try {
      const response = await fetchWithAuth("/devices/onboarding-token", {
        method: "POST",
        // The route validates its body with a strict Zod schema, so the
        // JSON content type is mandatory — without it Hono hands the
        // validator `{}` and ttlMinutes is silently dropped (#2777).
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ count, ttlMinutes, siteId }),
        // Under "All organizations" nothing else names the organization.
        ...(orgIdOverride ? { orgIdOverride } : {}),
      });

      if (!response.ok) {
        if (response.status === 401) {
          void navigateTo("/login", { replace: true });
          return;
        }
        let errorMessage = "Failed to generate installation token";
        try {
          const errorData = await response.json();
          const rawMessage = errorData.message || errorData.error || "";
          if (
            response.status === 403 &&
            rawMessage.toLowerCase().includes("mfa required")
          ) {
            errorMessage = "MFA_REQUIRED";
          } else {
            errorMessage =
              trustDenialMessage(errorData) || rawMessage || errorMessage;
          }
        } catch {
          if (response.status === 404) {
            errorMessage =
              "Token generation service not available. Please contact support.";
          } else if (response.status >= 500) {
            errorMessage = "Server error. Please try again later.";
          }
        }
        showTokenError(errorMessage);
        return;
      }

      const data = await response.json();
      if (!data.token) {
        showTokenError(
          "Server returned an unexpected response. Please try again.",
        );
        return;
      }
      if (generation !== cliDisplayGeneration.current) return;
      const boundSiteId = typeof data.siteId === "string" ? data.siteId : siteId;
      const maxUsage = typeof data.maxUsage === "number" ? data.maxUsage : null;
      const expiresAt = typeof data.expiresAt === "string" ? data.expiresAt : null;
      const serverUrl =
        typeof data.serverUrl === "string" && data.serverUrl ? data.serverUrl : null;
      setOnboardingToken(data.token);
      setTokenSiteId(boundSiteId);
      setTokenMaxUsage(maxUsage);
      setTokenExpiresAt(expiresAt);
      if (data.enrollmentSecret) {
        setEnrollmentSecret(data.enrollmentSecret);
      }
      if (serverUrl) {
        setTokenServerUrl(serverUrl);
      }
      if (userId && expiresAt) {
        rememberCliToken(
          userId,
          boundSiteId,
          {
            value: data.token,
            expiresAt,
            maxUsage,
            serverUrl,
            childKeyId: typeof data.childKeyId === "string" ? data.childKeyId : null,
            epoch,
          },
          data.enrollmentSecret || undefined,
        );
      } else if (userId) {
        console.warn("[AddDeviceModal] the token response had no expiresAt, so it is not remembered");
      }
    } catch (err) {
      showTokenError(
        err instanceof Error
          ? err.message
          : t("addDeviceModal.networkErrorPleaseCheckYourConnection"),
      );
    } finally {
      setTokenLoading(false);
      cliFetchInFlight.current = false;
    }
  }, [userId, clearCliToken, orgIdOverride]);

  // Re-mint the CLI token, e.g. after the operator bumps the device count or
  // wants a fresh one mid-session (#1108).
  const regenerateCliToken = useCallback(
    (count: number, ttlMinutes: number, siteId: string) => {
      setTokenCopied(false);
      void initializeCli(count, ttlMinutes, siteId);
    },
    [initializeCli],
  );

  // #7345: Download and Generate Link build from ONE parent key per site
  // (and per user), not one per click. The server returns the existing parent
  // when it is still good (`reused: true`) and mints one only when it is not;
  // the raw key never leaves the server, since neither artifact needs it.
  async function getAddDeviceParent(): Promise<
    { id: string; reused: boolean } | { error: string }
  > {
    const keyRes = await fetchWithAuth("/enrollment-keys/add-device-parent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ siteId: selectedSiteId, orgId: targetOrgId }),
    });
    if (!keyRes.ok) {
      const body = await keyRes
        .json()
        .catch(() => ({ error: t("addDeviceModal.failedToCreateEnrollmentKey") }));
      const rawMessage = extractApiError(body);
      if (keyRes.status === 403 && rawMessage.toLowerCase().includes("mfa required")) {
        return { error: "MFA_REQUIRED" };
      }
      return {
        error: trustDenialMessage(body) || rawMessage || `Failed to create enrollment key (${keyRes.status})`,
      };
    }
    const data = (await keyRes.json()) as { id: string; reused?: boolean };
    return { id: data.id, reused: data.reused === true };
  }

  // #7217: a parent minted for THIS attempt must not outlive a failed one. On
  // an HTTP failure the server discards it itself (the request carries
  // ?discardKeyOnFailure=1). When the request never got an answer — network
  // drop, timeout — the server may never have seen it, so the modal deletes
  // the key here. Best effort: a key it cannot delete is logged, and the next
  // attempt reuses it (#7345). A REUSED parent is never discarded either way:
  // it already backs installers delivered earlier.
  async function discardMintedKey(keyId: string) {
    try {
      const res = await fetchWithAuth(`/enrollment-keys/${keyId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        console.error("[AddDeviceModal] could not delete the enrollment key of a failed attempt", {
          keyId,
          status: res.status,
        });
      }
    } catch (err) {
      console.error("[AddDeviceModal] could not delete the enrollment key of a failed attempt", {
        keyId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Exchange a raw enrollment key token for a short-lived one-time handle, then
  // navigate to the public-download URL. This keeps the raw token out of browser
  // history, server logs, and referrer headers.
  async function downloadInstaller(
    keyId: string,
    rawToken: string,
    platform: "windows" | "macos",
  ) {
    const res = await fetchWithAuth(
      `/enrollment-keys/${keyId}/download-handle`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rawToken }),
      },
    );
    if (!res.ok) throw new Error("Failed to prepare download");
    const { handle } = (await res.json()) as { handle: string };
    window.location.href = `/api/v1/enrollment-keys/public-download/${platform}?h=${encodeURIComponent(handle)}`;
  }

  // Name of the site the current CLI token enrolls into, so a token minted
  // before the operator changed the picker never reads as the new site's.
  const tokenSiteName = tokenSiteId
    ? (orgSites.find((site) => site.id === tokenSiteId)?.name ?? null)
    : null;

  // Site picker shared by both tabs (#7035): the installer and the CLI token
  // are both enrollment keys bound to ONE site, so they read the same
  // `selectedSiteId`. `siteNotice` covers loading / load-failed / no-sites.
  const siteNotice =
    target.asks && !targetOrgId ? (
      <p className="rounded-md border p-4 text-sm text-muted-foreground">
        {t("addDeviceModal.chooseOrganizationFirst")}
      </p>
    ) : orgSites.length === 0 && sitesLoading ? (
      <div className="rounded-md border p-4 text-sm text-muted-foreground">
        {t("addDeviceModal.sitesLoading")}
      </div>
    ) : orgSites.length === 0 && (sitesError || target.organizationsFailed) ? (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
        {target.organizationsFailed
          ? t("addDeviceModal.organizationsLoadFailed")
          : t("addDeviceModal.sitesLoadFailed")}{" "}
        {target.retry && (
          <button
            type="button"
            onClick={target.retry}
            className="font-medium underline hover:no-underline"
          >
            {t("addDeviceModal.retrySites")}
          </button>
        )}
      </div>
    ) : target.noOrganizations ? (
      <div className="rounded-md border p-4 text-sm text-muted-foreground">
        {t("addDeviceModal.noOrganizations")}{" "}
        <a
          href="/organizations"
          className="font-medium text-foreground underline hover:no-underline"
        >
          {t("addDeviceModal.openOrganizations")}
        </a>
      </div>
    ) : orgSites.length === 0 ? (
      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-700">
        {t("addDeviceModal.noSitesAvailablePlease")}{" "}
        <a
          href="/organizations"
          className="font-medium underline hover:no-underline"
        >
          {t("addDeviceModal.createASite")}{" "}
        </a>{" "}
        {t("addDeviceModal.first")}{" "}
      </div>
    ) : null;

  // A restored link reports the uses it has left, not today's device count.
  const linkUses =
    (linkDetails?.restored ? linkDetails.maxUsage : null) ?? deviceCount;

  // The operator moving off a site discards what was remembered for it (#10923).
  // Only this handler does that: the first-site selection on open must not cost
  // a site its entry.
  const handleSiteChange = (siteId: string) => {
    if (userId && selectedSiteId && siteId !== selectedSiteId) {
      forgetSiteEnrollmentArtifacts(userId, selectedSiteId);
    }
    setSelectedSiteId(siteId);
  };
  const handleOrgChange = (orgId: string) => {
    handleSiteChange("");
    target.pickOrg(orgId);
  };

  const renderSiteSelect = (id: string) => (
    <div>
      <label
        htmlFor={id}
        className="block text-sm font-medium mb-1.5"
      >
        {t("addDeviceModal.site")}{" "}
      </label>
      <select
        id={id}
        data-testid={id}
        value={selectedSiteId}
        onChange={(e) => handleSiteChange(e.target.value)}
        className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      >
        {orgSites.map((site) => (
          <option key={site.id} value={site.id}>
            {site.name}
          </option>
        ))}
      </select>
    </div>
  );

  const handleTabChange = (tab: "installer" | "cli") => {
    setActiveTab(tab);
  };

  // --- Installer download ---
  const handleDownload = async () => {
    if (downloading || !selectedSiteId) return;
    const generation = ++downloadDisplayGeneration.current;
    const isShown = () => generation === downloadDisplayGeneration.current;
    const showDownloadError = (message: string) => {
      if (isShown()) setDownloadError(message);
    };
    setDownloading(true);
    setDownloadError(undefined);
    setDownloadSuccess(false);

    // Only a parent minted for this attempt may be discarded when it fails.
    let freshParentKeyId: string | undefined;
    // Set once the installer response is in hand: from then on the server
    // produced the artifact and the key is in use, whatever happens next.
    let downloadProduced = false;

    try {
      // Step 1: The site's parent key. The installer downloaded in step 2
      // carries a *bootstrap token* issued from this parent — whose own
      // max_usage IS the device count, redeemable once per device — not the
      // parent key itself (only the legacy macOS zip embeds a real child
      // enrollment key). The parent's own max_usage stays 1 (#2992): it is an
      // enforced enrollment budget, not a label.
      const parent = await getAddDeviceParent();
      if ("error" in parent) {
        showDownloadError(parent.error);
        return;
      }
      if (!parent.reused) freshParentKeyId = parent.id;

      // Step 2: Download installer (use longer timeout — binary can be large)
      const dlController = new AbortController();
      const dlTimeout = setTimeout(() => dlController.abort(), 120_000);
      let dlRes: Response;
      try {
        dlRes = await fetchWithAuth(
          `/enrollment-keys/${parent.id}/installer/${selectedPlatform}?count=${deviceCount}&ttlMinutes=${ttlMinutes}${parent.reused ? "" : `&${DISCARD_ON_FAILURE}`}`,
          { signal: dlController.signal },
        );
      } finally {
        clearTimeout(dlTimeout);
      }

      if (!dlRes.ok) {
        const body = await dlRes
          .json()
          .catch(() => ({ error: t("addDeviceModal.downloadFailed") }));
        showDownloadError(
          trustDenialMessage(body) ||
            extractApiError(body) ||
            `Download failed (${dlRes.status})`,
        );
        return;
      }

      downloadProduced = true;
      const blob = await dlRes.blob();
      const filename =
        filenameFromContentDisposition(
          dlRes.headers.get("Content-Disposition"),
        ) ?? fallbackInstallerFilename(selectedPlatform);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 60_000);

      if (isShown()) setDownloadSuccess(true);
    } catch (err) {
      if (freshParentKeyId && !downloadProduced) void discardMintedKey(freshParentKeyId);
      if (err instanceof DOMException && err.name === "AbortError") {
        showDownloadError(
          "Download timed out. Please check your connection and try again.",
        );
      } else {
        const message =
          err instanceof Error ? err.message : t("addDeviceModal.unknownError");
        showDownloadError(`Failed to download installer: ${message}`);
      }
    } finally {
      setDownloading(false);
    }
  };

  // --- Generate public link ---
  const handleGenerateLink = async () => {
    if (linkLoading || !selectedSiteId) return;
    const generation = ++linkDisplayGeneration.current;
    const epoch = currentRememberEpoch();
    const showLinkError = (message: string) => {
      if (generation === linkDisplayGeneration.current) setLinkError(message);
    };
    setLinkLoading(true);
    setLinkError(undefined);
    clearLink();
    // The operator asked to replace it, so it goes now, whether or not the new
    // mint succeeds (#10923).
    if (userId) forgetEnrollmentArtifact(userId, selectedSiteId, "link");

    let freshParentKeyId: string | undefined;
    let linkAnswered = false;
    try {
      // Step 1: The site's parent key. The link itself is its own short-coded
      // child row; the parent is shared with Download (#7345).
      const parent = await getAddDeviceParent();
      if ("error" in parent) {
        showLinkError(parent.error);
        return;
      }
      if (!parent.reused) freshParentKeyId = parent.id;

      // Step 2: Generate public link
      const linkRes = await fetchWithAuth(
        `/enrollment-keys/${parent.id}/installer-link${parent.reused ? "" : `?${DISCARD_ON_FAILURE}`}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            platform: selectedPlatform,
            count: deviceCount,
            ttlMinutes,
          }),
        },
      );
      linkAnswered = true;

      if (!linkRes.ok) {
        const body = await linkRes
          .json()
          .catch(() => ({ error: t("addDeviceModal.failedToGenerateLink") }));
        showLinkError(
          trustDenialMessage(body) ||
            extractApiError(body) ||
            `Failed to generate link (${linkRes.status})`,
        );
        return;
      }

      const linkData = await linkRes.json();
      if (generation !== linkDisplayGeneration.current) return;
      const expiresAt =
        typeof linkData.expiresAt === "string" ? linkData.expiresAt : null;
      const maxUsage =
        typeof linkData.maxUsage === "number" ? linkData.maxUsage : null;
      setGeneratedLink(linkData.shortUrl ?? linkData.url);
      setLinkDetails({
        expiresAt,
        maxUsage,
        platform: selectedPlatform,
        restored: false,
      });
      // Only the short URL lasts. The fallback `url` carries a single-use
      // download handle that dies within minutes, so it is not worth keeping.
      if (
        userId &&
        expiresAt &&
        typeof linkData.shortUrl === "string" &&
        typeof linkData.childKeyId === "string"
      ) {
        rememberInstallerLink(userId, selectedSiteId, {
          value: linkData.shortUrl,
          expiresAt,
          maxUsage,
          childKeyId: linkData.childKeyId,
          platform: selectedPlatform,
          epoch,
        });
      } else if (userId) {
        console.warn("[AddDeviceModal] the link response lacks a field it needs to be remembered", {
          hasShortUrl: typeof linkData.shortUrl === "string",
          hasChildKeyId: typeof linkData.childKeyId === "string",
          hasExpiresAt: Boolean(expiresAt),
        });
      }
    } catch (err) {
      if (freshParentKeyId && !linkAnswered) void discardMintedKey(freshParentKeyId);
      const message =
        err instanceof Error ? err.message : t("addDeviceModal.unknownError");
      showLinkError(`Failed to generate link: ${message}`);
    } finally {
      setLinkLoading(false);
    }
  };

  const handleCopyLink = async () => {
    if (!generatedLink) return;
    try {
      await navigator.clipboard.writeText(generatedLink);
      setLinkCopied(true);
      if (linkCopiedTimer.current) clearTimeout(linkCopiedTimer.current);
      linkCopiedTimer.current = setTimeout(() => setLinkCopied(false), 2000);
      showToast({
        type: "success",
        message: t("addDeviceModal.linkCopiedToClipboard"),
      });
    } catch {
      showToast({
        type: "error",
        message: t("addDeviceModal.failedToCopyLink"),
      });
    }
  };

  // --- CLI helpers ---
  const handleCopyToken = async () => {
    if (!onboardingToken) return;
    try {
      await navigator.clipboard.writeText(onboardingToken);
      setTokenCopied(true);
      if (tokenCopiedTimer.current) clearTimeout(tokenCopiedTimer.current);
      tokenCopiedTimer.current = setTimeout(() => setTokenCopied(false), 2000);
    } catch {
      showToast({
        type: "error",
        message: t("addDeviceModal.failedToCopyToken"),
      });
    }
  };

  const handleCopyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      showToast({
        type: "success",
        message: t("addDeviceModal.commandCopiedToClipboard"),
      });
    } catch {
      showToast({
        type: "error",
        message: t("addDeviceModal.failedToCopyCommand"),
      });
    }
  };

  const title = target.orgName
    ? t("addDeviceModal.addNewDeviceTo", { organization: target.orgName })
    : t("addDeviceModal.addNewDevice");

  return (
    <Dialog
      open={isOpen}
      onClose={onClose}
      title={title}
      maxWidth="2xl"
      // D14: the CLI > Windows tab makes this panel taller than a common
      // 1280x900 viewport, which pushes the Done button below the fold when
      // the backdrop centers it — only Esc could close the modal. Top-align
      // and let the backdrop itself scroll instead.
      alignTop
    >
      {/* A control that takes focus is scrolled out from under the devices that connected, which stay at the top. */}
      <div className="p-6 [&_:is(a,button,input,select)]:scroll-mt-52">
        <h2 className="text-lg font-semibold mb-4 break-words">{title}</h2>

        {/* Under "All organizations": whose device it is comes first. */}
        {target.asks && (
          <div className="mb-4">
            <label
              htmlFor="add-device-org"
              className="block text-sm font-medium mb-1.5"
            >
              {t("common:labels.organization")}
            </label>
            <select
              id="add-device-org"
              data-testid="add-device-org"
              value={targetOrgId ?? ""}
              onChange={(e) => handleOrgChange(e.target.value)}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="" disabled>
                {t("addDeviceModal.selectOrganization")}
              </option>
              {target.options.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Tab bar */}
        <div className="flex gap-1 mb-6 border-b">
          {(["installer", "cli"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              data-testid={`tab-${tab}`}
              onClick={() => handleTabChange(tab)}
              className={`px-4 py-2 text-sm font-medium border-b-2 transition ${
                activeTab === tab
                  ? "border-primary text-primary"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {tab === "installer"
                ? t("addDeviceModal.downloadInstaller")
                : t("addDeviceModal.cliCommands")}
            </button>
          ))}
        </div>

        {/* Above the steps: a person who waits looks there, not under them. */}
        <AddDeviceArrivals
          liveEvents={liveEvents}
          orgId={targetOrgId}
          siteId={selectedSiteId}
          installing={[
            onboardingToken,
            generatedLink,
            downloadSuccess ? "download" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        />

        {/* Installer tab */}
        {activeTab === "installer" && (
          <div className="space-y-5">
            {siteNotice ?? (
              <>
                {renderSiteSelect("installer-site")}

                {/* Platform selector */}
                <div>
                  <label className="block text-sm font-medium mb-1.5">
                    {t("addDeviceModal.platform")}
                  </label>
                  <div className="flex gap-2">
                    {(["windows", "macos"] as const).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setSelectedPlatform(p)}
                        className={`flex-1 rounded-md px-4 py-2.5 text-sm font-medium transition border ${
                          selectedPlatform === p
                            ? "bg-primary text-primary-foreground border-primary"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground border-border"
                        }`}
                      >
                        {p === "windows"
                          ? t("addDeviceModal.windowsMsi")
                          : t("addDeviceModal.macosZip")}
                      </button>
                    ))}
                  </div>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    {t("addDeviceModal.forLinuxUseTheCliCommands")}{" "}
                  </p>
                </div>

                {/* Device count */}
                <div>
                  <label
                    htmlFor="device-count"
                    className="block text-sm font-medium mb-1.5"
                  >
                    {t("addDeviceModal.numberOfDevices")}{" "}
                  </label>
                  <input
                    id="device-count"
                    data-testid="device-count"
                    type="number"
                    value={deviceCount}
                    // Round: the field has no `step` and isn't in a <form>, so
                    // "2.5" is reachable. Both routes this value reaches bound
                    // it to an int — `?count=` on the installer download and
                    // `count` on the installer-link POST — so a fraction 400s
                    // with a wire field name the operator has never seen. Clamp
                    // it to something valid here instead. (The CLI tab's own
                    // count field is a different input on a route that
                    // truncates rather than rejects.)
                    onChange={(e) =>
                      setDeviceCount(
                        Math.min(
                          1000,
                          Math.max(1, Math.round(Number(e.target.value)) || 1),
                        ),
                      )
                    }
                    min={1}
                    max={1000}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t("addDeviceModal.howManyDevicesWillUseThis")}{" "}
                  </p>
                </div>

                {/* Link expiry */}
                <div>
                  <label
                    htmlFor="link-ttl"
                    className="block text-sm font-medium mb-1.5"
                  >
                    {t("addDeviceModal.linkExpiresIn")}{" "}
                  </label>
                  <select
                    id="link-ttl"
                    value={ttlMinutes}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isFinite(n)) setTtlMinutes(n);
                    }}
                    className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    data-testid="link-ttl"
                  >
                    {ttlOptions.map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {ttlOptionLabel(minutes)}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(
                      "addDeviceModal.afterThisWindowTheDownloadedInstaller",
                    )}{" "}
                  </p>
                </div>

                {/* Download button */}
                <button
                  type="button"
                  onClick={handleDownload}
                  disabled={downloading || !selectedSiteId}
                  className="w-full h-10 rounded-md bg-primary text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {downloading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t("addDeviceModal.generatingInstaller")}{" "}
                    </>
                  ) : downloadSuccess ? (
                    <>
                      <Check className="h-4 w-4" />
                      {t("addDeviceModal.downloaded")}{" "}
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4" />
                      {t("addDeviceModal.downloadInstaller")}{" "}
                    </>
                  )}
                </button>

                {/* Generate Link button */}
                <button
                  type="button"
                  data-testid="generate-link"
                  onClick={handleGenerateLink}
                  disabled={linkLoading || !selectedSiteId}
                  className="w-full h-10 rounded-md border border-primary text-sm font-medium text-primary hover:bg-primary/5 disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {linkLoading ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      {t("addDeviceModal.generatingLink")}{" "}
                    </>
                  ) : (
                    <>
                      <Link className="h-4 w-4" />
                      {generatedLink
                        ? t("addDeviceModal.generateNewLink")
                        : t("addDeviceModal.generateLink")}{" "}
                    </>
                  )}
                </button>

                {/* Generated link display */}
                {generatedLink && (
                  <div className="rounded-md border border-green-500/40 bg-green-500/10 p-3 space-y-2">
                    <p className="text-xs font-medium text-green-700">
                      {t("addDeviceModal.shareThisLinkToDownloadThe")}{" "}
                    </p>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={generatedLink}
                        className="flex-1 h-9 rounded-md border bg-background px-3 text-xs font-mono focus:outline-hidden"
                        onClick={(e) => (e.target as HTMLInputElement).select()}
                      />
                      <button
                        type="button"
                        onClick={handleCopyLink}
                        className="h-9 px-3 rounded-md bg-primary text-primary-foreground text-xs font-medium hover:opacity-90 flex items-center gap-1.5"
                      >
                        {linkCopied ? (
                          <Check className="h-3.5 w-3.5" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {linkCopied
                          ? t("addDeviceModal.copied")
                          : t("addDeviceModal.copy")}
                      </button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("addDeviceModal.validFor")}{" "}
                      {linkUses > 1
                        ? `${linkUses} downloads`
                        : t("addDeviceModal.n1Download")}
                      {t("addDeviceModal.noLoginRequired")}{" "}
                    </p>
                    {linkDetails?.restored && linkDetails.expiresAt && (
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="link-reuse"
                      >
                        {t("addDeviceModal.linkReuse", {
                          platform:
                            linkDetails.platform === "macos" ? "macOS" : "Windows",
                          date: formatDateTime(linkDetails.expiresAt),
                        })}
                      </p>
                    )}
                  </div>
                )}

                {/* Link errors */}
                {linkError === "MFA_REQUIRED" && (
                  <div
                    className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700"
                    data-testid="link-mfa-required"
                  >
                    {isSsoOnlyAccount ? (
                      t("addDeviceModal.mfaRequiredSsoLinks")
                    ) : (
                      <>
                        {t("addDeviceModal.multiFactorAuthenticationIsRequiredTo")}{" "}
                        <a
                          href="/settings/profile"
                          className="font-medium underline hover:no-underline"
                        >
                          {t("addDeviceModal.setUpMfaInYourProfile")}{" "}
                        </a>{" "}
                        {t("addDeviceModal.andSignInAgainThenRetry")}{" "}
                      </>
                    )}
                  </div>
                )}

                {linkError && linkError !== "MFA_REQUIRED" && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                    {linkError}
                    <button
                      type="button"
                      onClick={handleGenerateLink}
                      className="ml-2 underline hover:no-underline"
                    >
                      {t("addDeviceModal.retry")}{" "}
                    </button>
                  </div>
                )}

                {/* MFA error */}
                {downloadError === "MFA_REQUIRED" && (
                  <div
                    className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700"
                    data-testid="download-mfa-required"
                  >
                    {isSsoOnlyAccount ? (
                      t("addDeviceModal.mfaRequiredSsoInstallers")
                    ) : (
                      <>
                        {t("addDeviceModal.multiFactorAuthenticationIsRequiredTo2")}{" "}
                        <a
                          href="/settings/profile"
                          className="font-medium underline hover:no-underline"
                        >
                          {t("addDeviceModal.setUpMfaInYourProfile")}{" "}
                        </a>{" "}
                        {t("addDeviceModal.andSignInAgainThenRetry")}{" "}
                      </>
                    )}
                  </div>
                )}

                {/* Other errors */}
                {downloadError && downloadError !== "MFA_REQUIRED" && (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                    {downloadError}
                    <button
                      type="button"
                      onClick={handleDownload}
                      className="ml-2 underline hover:no-underline"
                    >
                      {t("addDeviceModal.retry")}{" "}
                    </button>
                  </div>
                )}

                {/* Success message */}
                {downloadSuccess && (
                  <div className="rounded-md border border-green-500/40 bg-green-500/10 p-3 text-sm text-green-700">
                    {t("addDeviceModal.installerDownloadedRunItOn")}{" "}
                    {deviceCount > 1
                      ? `up to ${deviceCount} devices`
                      : t("addDeviceModal.theTargetDevice")}{" "}
                    {t("addDeviceModal.toEnroll")}{" "}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* CLI Commands tab */}
        {activeTab === "cli" && (
          <div className="space-y-6">
            <p className="text-sm text-muted-foreground">
              {t("addDeviceModal.installTheBreezeAgentOnYour")}{" "}
            </p>

            {siteNotice ?? renderSiteSelect("cli-site")}

            {/* Token section */}
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-3">
                {t("addDeviceModal.step1CopyYourInstallationToken")}{" "}
              </p>
              <div className="rounded-lg border bg-muted/30 p-4">
                <div className="flex items-center justify-between mb-2">
                  <label className="text-sm font-medium">
                    {t("addDeviceModal.installationToken")}
                  </label>
                  <button
                    type="button"
                    onClick={handleCopyToken}
                    disabled={tokenLoading || !onboardingToken}
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-50"
                  >
                    <Copy className="h-3 w-3" />
                    {tokenCopied
                      ? t("addDeviceModal.copied2")
                      : t("addDeviceModal.copy")}
                  </button>
                </div>
                {tokenLoading ? (
                  <div className="flex items-center gap-2 py-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span className="text-sm text-muted-foreground">
                      {t("addDeviceModal.generatingToken")}
                    </span>
                  </div>
                ) : tokenError === "MFA_REQUIRED" ? (
                  <div
                    className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700"
                    data-testid="token-mfa-required"
                  >
                    {isSsoOnlyAccount ? (
                      t("addDeviceModal.mfaRequiredSsoTokens")
                    ) : (
                      <>
                        {t("addDeviceModal.multiFactorAuthenticationIsRequiredTo3")}{" "}
                        <a
                          href="/settings/profile"
                          className="font-medium underline hover:no-underline"
                        >
                          {t("addDeviceModal.setUpMfaInYourProfile")}{" "}
                        </a>{" "}
                        {t("addDeviceModal.andSignInAgainThenRetry")}{" "}
                      </>
                    )}
                  </div>
                ) : tokenError ? (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                    {tokenError}
                    <button
                      type="button"
                      onClick={() => {
                        void initializeCli(
                          cliDeviceCount,
                          cliTtlMinutes,
                          selectedSiteId,
                        );
                      }}
                      className="ml-2 underline hover:no-underline"
                    >
                      {t("addDeviceModal.retry")}{" "}
                    </button>
                  </div>
                ) : onboardingToken ? (
                  <code className="block rounded-md bg-background p-3 text-sm font-mono break-all">
                    {onboardingToken}
                  </code>
                ) : (
                  <p
                    className="py-2 text-sm text-muted-foreground"
                    data-testid="cli-token-empty"
                  >
                    {t("addDeviceModal.cliTokenNotGenerated")}
                  </p>
                )}

                {/* #1108: a single CLI command is single-use by default — make
                    multi-machine installs explicit and let the operator re-mint. */}
                {!tokenLoading && !tokenError && (
                  <div className="mt-3 flex flex-wrap items-end justify-between gap-3 border-t pt-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <div>
                        <label
                          htmlFor="cli-device-count"
                          className="block text-xs font-medium text-muted-foreground mb-1"
                        >
                          {t("addDeviceModal.numberOfDevices")}{" "}
                        </label>
                        <input
                          id="cli-device-count"
                          data-testid="cli-device-count"
                          type="number"
                          min={1}
                          max={1000}
                          value={cliDeviceCount}
                          // Until the site is known its defaults may still replace the number.
                          disabled={!selectedSiteId}
                          onChange={(e) =>
                            setCliDeviceCount(
                              Math.min(
                                1000,
                                Math.max(1, Number(e.target.value) || 1),
                              ),
                            )
                          }
                          className="w-24 rounded-md border bg-background px-2 py-1 text-sm disabled:opacity-50"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="cli-link-ttl"
                          className="block text-xs font-medium text-muted-foreground mb-1"
                        >
                          {t("addDeviceModal.linkExpiresIn")}
                        </label>
                        <select
                          id="cli-link-ttl"
                          data-testid="cli-link-ttl"
                          value={cliTtlMinutes}
                          disabled={!selectedSiteId}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            if (Number.isFinite(n)) setCliTtlMinutes(n);
                          }}
                          className="rounded-md border bg-background px-2 py-1 text-sm disabled:opacity-50"
                        >
                          {cliTtlOptions.map((minutes) => (
                            <option key={minutes} value={minutes}>
                              {ttlOptionLabel(minutes)}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="button"
                        data-testid="cli-regenerate-token"
                        disabled={!selectedSiteId}
                        onClick={() =>
                          regenerateCliToken(
                            cliDeviceCount,
                            cliTtlMinutes,
                            selectedSiteId,
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                      >
                        {onboardingToken
                          ? t("addDeviceModal.generateNewToken")
                          : t("addDeviceModal.generateToken")}
                      </button>
                    </div>
                    {onboardingToken && (
                      <div className="text-xs text-muted-foreground">
                        <p>
                          {tokenMaxUsage === 1
                            ? t("addDeviceModal.singleUseValidForOneDevice")
                            : `Valid for ${tokenMaxUsage ?? cliDeviceCount} device enrollments.`}
                        </p>
                        {tokenSiteName && (
                          <p data-testid="cli-token-site">
                            {t("addDeviceModal.cliTokenSite", {
                              site: tokenSiteName,
                            })}
                          </p>
                        )}
                        {tokenRestored && tokenExpiresAt && (
                          <p data-testid="cli-token-reuse">
                            {tokenVerified
                              ? t("addDeviceModal.cliTokenReuseVerified", {
                                  date: formatDateTime(tokenExpiresAt),
                                })
                              : t("addDeviceModal.cliTokenReuse", {
                                  date: formatDateTime(tokenExpiresAt),
                                })}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Commands section */}
            {(() => {
              const commandPlatform =
                selectedOS === "windows" ? "windows" : "linux";
              // #7628: never render a command until a real key exists. A
              // "<TOKEN>" placeholder looked runnable, got copied, and failed
              // enrollment with enrollment_key_not_found (exit 11).
              const command =
                onboardingToken && !tokenLoading && !tokenError
                  ? buildInstallCommands({
                      // #8120: the server's runtime URL first. The build-time
                      // PUBLIC_API_URL is empty in the published image, and
                      // the page origin is the dashboard host on split
                      // dashboard/API deployments.
                      apiUrl:
                        tokenServerUrl ||
                        import.meta.env.PUBLIC_API_URL ||
                        window.location.origin,
                      token: onboardingToken,
                      enrollmentSecret: enrollmentSecret || undefined,
                    })[commandPlatform]
                  : null;
              const commandOptions = [
                { platform: "windows", label: t("addDeviceModal.windows2") },
                { platform: "linux", label: t("addDeviceModal.linuxMacos") },
              ] as const;

              return (
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-3">
                    {t("addDeviceModal.step2RunTheInstallCommand")}{" "}
                  </p>
                  <div className="flex gap-1 mb-3">
                    {commandOptions.map(({ platform, label }) => (
                      <button
                        key={platform}
                        type="button"
                        onClick={() => setSelectedOS(platform)}
                        className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                          commandPlatform === platform
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-4">
                    {command ? (
                      <div className="flex items-start justify-between gap-2">
                        <code
                          className="text-xs font-mono text-muted-foreground break-all"
                          data-testid="cli-command"
                        >
                          {command}
                        </code>
                        <button
                          type="button"
                          data-testid="cli-copy-command"
                          aria-label={t("addDeviceModal.copyCommand")}
                          onClick={() => handleCopyCommand(command)}
                          className="shrink-0 p-1 hover:bg-muted rounded"
                        >
                          <Copy className="h-4 w-4" />
                        </button>
                      </div>
                    ) : (
                      <p
                        className="text-sm text-muted-foreground"
                        data-testid="cli-command-needs-token"
                      >
                        {t("addDeviceModal.cliCommandNeedsToken")}
                      </p>
                    )}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {commandPlatform === "windows"
                      ? t("addDeviceModal.runAsAdministratorInPowershell")
                      : t("addDeviceModal.runInTerminal")}
                  </p>
                </div>
              );
            })()}

            {/* Wait for connection */}
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-3">
                {t("addDeviceModal.step3WaitForConnection")}{" "}
              </p>
              <div className="rounded-md border border-blue-500/40 bg-blue-500/10 p-4 text-sm">
                <p className="text-blue-600 text-xs">
                  {tokenExpiresAt
                    ? `The installation token expires ${formatTokenExpiry(tokenExpiresAt)}.`
                    : t(
                        "addDeviceModal.theInstallationTokenExpiresAfterA",
                      )}{" "}
                  {t("addDeviceModal.yourDeviceWillAppearInThe")}{" "}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="mt-6 flex items-start justify-between gap-4">
          <div className="text-xs text-muted-foreground">
            <p>
              {t("addDeviceModal.needToUninstall")}{" "}
              <a
                href="/api/v1/agents/uninstall.sh"
                download="uninstall.sh"
                className="underline hover:text-foreground"
              >
                {t("addDeviceModal.linuxMacos")}{" "}
              </a>
            </p>
            {sha256s["uninstall.sh"] && (
              <p className="mt-1 font-mono text-[10px] leading-tight">
                SHA256: {sha256s["uninstall.sh"]}
                <br />
                {t("addDeviceModal.macos2")}{" "}
                <code>shasum -a 256 uninstall.sh</code>
                <br />
                {t("addDeviceModal.linux2")} <code>sha256sum uninstall.sh</code>
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-10 shrink-0 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t("addDeviceModal.done")}{" "}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
