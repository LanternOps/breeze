import { useCallback, useEffect, useMemo, useRef, useState, useId } from "react";
import {
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  Plus,
  Sparkles,
  CheckCircle,
  Upload,
} from "lucide-react";
import { asList, hasList } from '@/lib/asList';
import {
  SOFTWARE_FILE_TYPES,
  deriveSoftwareFileTypeFromUrl,
  formatSuccessExitCodes,
  parseSuccessExitCodesText,
  validateSoftwareVersionInstallSpec,
  type DetectionRule,
  type InstallSpecIssue,
  type SoftwareFileType,
} from "@breeze/shared";
import { applySilentArgsPrefill } from "@/lib/installerArgsPrefill";
import { cn } from "@/lib/utils";
import { ActionError, handleActionError, runAction } from "@/lib/runAction";
import { isTrustDenial } from "@/lib/trustProbation";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import ReadFailed from "../shared/ReadFailed";
import { showToast } from "../shared/Toast";
import { useUnsavedGuard } from "../settings/partnerSettings/useUnsavedGuard";
import { LoadErrorState, LoadingState, StateRegion, loadErrorFromThrown, readBody, type LoadError } from "../shared/states";
import { fetchWithAuth } from "../../stores/auth";
import { usePackageUploadsGate } from "../../stores/featuresStore";
import { findUnknownTokens } from "@/lib/installerVariables";
import { applyOsHint } from "@/lib/installerPackageHints";
import { bumpVersionString, substituteVersionInUrl } from "@/lib/versionBump";
import { uploadPackageVersion } from "../../lib/softwarePackageUpload";
import DetectionRulesEditor from "./DetectionRulesEditor";
import InstallScriptsFields from "./InstallScriptsFields";
import VariableInput, { type DeviceCustomField } from "./VariableInput";
import { useTenantVariables } from "@/lib/tenantVariableTokens";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
type Architecture = "x64" | "arm64" | "x86";
type VersionEntry = {
  id: string;
  version: string;
  releaseDate: string;
  architecture: Architecture;
  fileType: string;
  originalFileName: string;
  notes: string[];
  isLatest: boolean;
  // Full metadata, kept so Edit and add-version prefill don't refetch.
  downloadUrl: string;
  silentInstallArgs: string;
  silentUninstallArgs: string;
  supportedOs: string[];
  detectionRules: DetectionRule[];
  successExitCodes: number[];
  // #6958: stored scripts are dispatched only when installScriptsEnabled.
  preInstallScript: string | null;
  postInstallScript: string | null;
  installScriptsEnabled: boolean;
};

const isPresentScript = (v: string | null) => typeof v === "string" && v.trim() !== "";
function hasStoredScripts(entry: VersionEntry): boolean {
  return isPresentScript(entry.preInstallScript) || isPresentScript(entry.postInstallScript);
}
/** A version holding scripts that were stored but never enabled (pre-#6958, or a writer without devices.execute). */
function hasInactiveStoredScripts(entry: VersionEntry): boolean {
  return hasStoredScripts(entry) && !entry.installScriptsEnabled;
}
/** Installer types that take no silent-install args; the API rejects new ones
 *  (validateSoftwareVersionInstallSpec, #9983), so the form never offers them. */
const ARGS_HIDDEN_FILE_TYPES: ReadonlySet<string> = new Set(["pkg", "dmg", "deb", "zip"]);
function formatDate(dateString: string, timezone?: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;
  return date.toLocaleDateString([], { timeZone: timezone });
}
function normalizeVersion(
  raw: Record<string, unknown>,
  index: number,
): VersionEntry {
  const notesRaw = raw.notes ?? raw.releaseNotes ?? raw.changelog;
  let notes: string[] = [];
  if (typeof notesRaw === "string") {
    notes = notesRaw
      .split("\n")
      .map((n) => n.trim())
      .filter(Boolean);
  } else if (Array.isArray(notesRaw)) {
    notes = notesRaw.map((n) => String(n)).filter(Boolean);
  }
  const archRaw = raw.architecture ?? raw.arch ?? raw.platform ?? "x64";
  let architecture: Architecture = "x64";
  if (["arm64", "arm", "aarch64"].includes(String(archRaw).toLowerCase())) {
    architecture = "arm64";
  } else if (
    ["x86", "i386", "i686", "32bit"].includes(String(archRaw).toLowerCase())
  ) {
    architecture = "x86";
  }
  const supportedOsRaw = raw.supportedOs;
  const detectionRulesRaw = raw.detectionRules;
  const successExitCodesRaw = raw.successExitCodes;
  return {
    id: String(raw.id ?? raw.versionId ?? `ver-${index}`),
    version: String(raw.version ?? ""),
    releaseDate: String(raw.releaseDate ?? raw.releasedAt ?? ""),
    architecture,
    fileType: String(raw.fileType ?? ""),
    originalFileName: String(raw.originalFileName ?? ""),
    notes,
    isLatest: Boolean(raw.isLatest ?? raw.is_latest ?? false),
    downloadUrl: typeof raw.downloadUrl === "string" ? raw.downloadUrl : "",
    silentInstallArgs:
      typeof raw.silentInstallArgs === "string" ? raw.silentInstallArgs : "",
    silentUninstallArgs:
      typeof raw.silentUninstallArgs === "string" ? raw.silentUninstallArgs : "",
    supportedOs: Array.isArray(supportedOsRaw)
      ? supportedOsRaw.map((o) => String(o).toLowerCase())
      : [],
    detectionRules: Array.isArray(detectionRulesRaw)
      ? (detectionRulesRaw as DetectionRule[])
      : [],
    successExitCodes: Array.isArray(successExitCodesRaw)
      ? successExitCodesRaw
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n))
      : [],
    preInstallScript:
      typeof raw.preInstallScript === "string" ? raw.preInstallScript : null,
    postInstallScript:
      typeof raw.postInstallScript === "string" ? raw.postInstallScript : null,
    installScriptsEnabled: raw.installScriptsEnabled === true,
  };
}
/**
 * Server-acknowledged bytes → a percentage safe to render as a CSS width.
 *
 * Progress from the chunked uploader is NOT monotonic: a lost-state resync
 * legitimately reports `bytesReceived: 0` and the transfer restarts from the
 * beginning. That regression is real and worth showing, so it is deliberately
 * not clamped upward to a high-water mark — but it must never produce a
 * negative width, and a zero/unknown total must never produce `NaN%`.
 */
function toPercent(sentBytes: number, totalBytes: number): number {
  if (!Number.isFinite(sentBytes) || !Number.isFinite(totalBytes)) return 0;
  if (totalBytes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((sentBytes / totalBytes) * 100)));
}
/**
 * A failed upload always names its HTTP status: a body without a reason means
 * the answer was not the API's (a proxy's 413/502/504 page), and the status is
 * then the only hint (#2794). The uploader's own messages, e.g.
 * upload_instance_mismatch, pass through as they are, and so does a refusal
 * with `details`, which name the fields.
 */
async function withHttpStatus(response: Response): Promise<Response> {
  if (response.ok || response.status === 401) return response;
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (body?.details) return new Response(JSON.stringify(body), { status: response.status });
  const detail = [body?.error, body?.message].find((text) => typeof text === "string")
    ?? i18n.t("policies:software.softwareVersionManager.failedToUploadVersion");
  const status = `HTTP ${response.status}`;
  // The uploader names the status itself when the body had no reason of its own.
  const error = String(detail).includes(status) ? detail : `${detail} (${status})`;
  return new Response(JSON.stringify({ ...body, error }), { status: response.status });
}
/** A stored fileType is a bare string; narrow it to the selector's union so a
 *  value the server no longer recognizes falls back to "" (infer) rather than
 *  pinning the form to a bogus type. */
function asFileType(raw: string): "" | SoftwareFileType {
  return (SOFTWARE_FILE_TYPES as readonly string[]).includes(raw)
    ? (raw as SoftwareFileType)
    : "";
}
/** Blank is allowed (an uploaded file can be the source). Otherwise require an
 *  http(s) URL; `{{token}}` deploy-time variables are swapped for a placeholder
 *  first so they don't trip the parser. */
function isValidDownloadUrl(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  try {
    const url = new URL(value.replace(/\{\{[^}]*\}\}/g, "x"));
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const EMPTY_FORM = {
  version: "",
  architecture: "x64" as Architecture,
  notes: "",
  silentInstallArgs: "",
  silentUninstallArgs: "",
  downloadUrl: "",
  // "" = let the server infer from the URL. Only meaningful for the URL
  // source; the upload path derives it from the uploaded filename.
  fileType: "" as "" | SoftwareFileType,
  supportedOs: [] as string[],
  detectionRules: [] as DetectionRule[],
  // Raw free text (issue #7038); parsed with parseSuccessExitCodesText at
  // submit time. Codes ADD to the agent's built-in success codes (0 always;
  // 3010/1641 for exe/msi) — they never replace them.
  successExitCodesRaw: "",
  // #10037: editable on add (seeded from the latest version); shown read-only
  // on edit, because the PATCH route keeps a version's scripts immutable.
  preInstallScript: "",
  postInstallScript: "",
  file: null as File | null,
  fileName: "",
};

/** A version that was sent to be added, and what the list held before it. */
interface AddAttempt {
  version: string;
  architecture: Architecture;
  known: ReadonlySet<string>;
  /** Nothing is left to send: from here the server can add it without this page, also after a cancel. */
  allSent: boolean;
  /** It was found in the list, and said. */
  found?: boolean;
}

interface SoftwareVersionManagerProps {
  timezone?: string;
  catalogId?: string;
  /** When rendered inside the package detail modal, drop the page heading and
   *  the full-page comparison cards — the modal supplies its own chrome. */
  embedded?: boolean;
  /** #6958: a Breeze-pinned built-in (builtinPackageKey set). Versions are
   *  managed by Breeze: no add, edit or promote here (the API answers 403). */
  builtinReadOnly?: boolean;
  /** The signed-in user may change software (`devices.write`). Without it the versions are shown, with nothing to change them. */
  canWrite?: boolean;
  /** The signed-in user may deploy (`devices.execute`). The API asks for it to add a version and to change which one is the latest. */
  canDeploy?: boolean;
  /** Named in the question before the latest version changes. */
  packageName?: string;
  /** Who owns the package (#11412). Partner-owned packages are written through
   *  the same upload routes, but only by a full-partner admin. */
  ownerScope?: "organization" | "partner";
  /** The signed-in user's `canManagePartnerWide`. Only an explicit `false`
   *  disables the form; `undefined` (not loaded yet) leaves it enabled and the
   *  server still answers 403. */
  canManagePartnerWide?: boolean;
  /** Set on a built-in integration package: blank install args default to the
   *  package's own template server-side. */
  integrationProvider?: "huntress" | "sentinelone";
  /** Package managers that install this package ("winget", "Homebrew"), as far as the page knows. */
  packageManagers?: readonly string[];
  /** Told when an upload or a save starts and ends: leaving meanwhile loses it. */
  onBusyChange?: (busy: boolean) => void;
}
export default function SoftwareVersionManager({
  timezone,
  catalogId: propCatalogId,
  embedded = false,
  builtinReadOnly = false,
  canWrite = true,
  canDeploy = true,
  packageName,
  ownerScope = "organization",
  canManagePartnerWide,
  integrationProvider,
  packageManagers = [],
  onBusyChange,
}: SoftwareVersionManagerProps) {
  const fieldId = useId();
  useTranslation("policies");
  const [versions, setVersions] = useState<VersionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const versionsReadSeq = useRef(0);
  // The package whose versions are in `versions`.
  const versionsOf = useRef<string | undefined>(undefined);
  // Submit failure (#12777): shown beside the submit button, not in the
  // banner above the long form where it scrolls out of view.
  const [formError, setFormError] = useState<string>();
  const [latestId, setLatestId] = useState<string>("");
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Non-empty while the form edits an existing version (PATCH) instead of
  // creating a new one.
  const [editingVersionId, setEditingVersionId] = useState<string>("");
  const [selectedVersionId, setSelectedVersionId] = useState<string>("");
  const [saving, setSaving] = useState(false);
  // The question keeps what it was opened for, also when the list is read again.
  const [latestQuestion, setLatestQuestion] = useState<{
    catalogId: string;
    versionId: string;
    version: string;
    current: string;
  } | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [deleteQuestion, setDeleteQuestion] = useState<{
    catalogId: string;
    versionId: string;
    version: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  // A cancelled upload still has to end; leaving loses nothing any more.
  const [cancelled, setCancelled] = useState(false);
  // A version that may have been added although no clear answer said so.
  const [unclearAdd, setUnclearAdd] = useState<AddAttempt | null>(null);
  const attemptRef = useRef<AddAttempt | null>(null);
  const mountedRef = useRef(true);
  const busy = (saving && !cancelled) || promoting || deleting;
  useUnsavedGuard(busy, i18n.t("policies:software.softwareVersionManager.leaveMeaning"));
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  const [catalogId, setCatalogId] = useState(propCatalogId ?? "");
  const [customFields, setCustomFields] = useState<DeviceCustomField[]>([]);
  // Tenant variables (#3409) — offered as `{{var.<key>}}` in the same picker.
  const tenantVariables = useTenantVariables();
  // Without S3 configured the upload routes 503, so gray the file picker out
  // up front instead of failing after the user chose a file.
  const { enabled: uploadsEnabled } = usePackageUploadsGate();
  const readOnly = builtinReadOnly || !canWrite;
  const partnerWriteBlocked =
    ownerScope === "partner" && canManagePartnerWide === false;
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Owns the in-flight chunked upload so Cancel (and unmount) can actually stop
  // it. A ref, not state: it must survive re-renders without causing one, and
  // the progress bar already re-renders on every acknowledged chunk.
  const uploadAbortRef = useRef<AbortController | null>(null);
  const [formState, setFormState] = useState(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<{
    version?: string;
    downloadUrl?: string;
  }>({});
  const versionInputRef = useRef<HTMLInputElement>(null);
  const downloadUrlWrapRef = useRef<HTMLDivElement>(null);
  // `quiet`: read again behind the list on screen, without the loading state.
  // Resolves to the list that was read; "stale" when a newer read took over, null when it failed.
  const fetchVersions = useCallback(async (
    { quiet = false }: { quiet?: boolean } = {},
  ): Promise<VersionEntry[] | "stale" | null> => {
    const seq = ++versionsReadSeq.current;
    const isStale = () => seq !== versionsReadSeq.current;
    if (versionsOf.current !== propCatalogId) {
      // Another package: its page never shows the versions of the previous one.
      versionsOf.current = propCatalogId;
      setVersions([]);
      setLatestId("");
      setSelectedVersionId("");
    }
    try {
      if (!quiet) setLoading(true);
      setLoadError(null);
      let resolvedCatalogId = propCatalogId ?? catalogId;
      if (!resolvedCatalogId) {
        const payload = await readBody(await fetchWithAuth("/software/catalog"));
        if (isStale()) return "stale";
        const catalogData = asList(payload);
        if (Array.isArray(catalogData) && catalogData.length > 0) {
          resolvedCatalogId = String(
            (catalogData[0] as Record<string, unknown>).id,
          );
          setCatalogId(resolvedCatalogId);
        }
      }
      if (!resolvedCatalogId) {
        setVersions([]);
        setLoading(false);
        return [];
      }
      const versionsResponse = await fetchWithAuth(
        `/software/catalog/${resolvedCatalogId}/versions`,
      );
      const versionsPayload = await readBody(versionsResponse);
      if (isStale()) return "stale";
      if (!hasList(versionsPayload, 'versions')) throw new Error('software versions: malformed response');
      const versionsList =
        asList(versionsPayload, 'versions');
      const normalizedVersions = Array.isArray(versionsList)
        ? versionsList.map((v: Record<string, unknown>, i: number) =>
            normalizeVersion(v, i),
          )
        : [];
      setVersions(normalizedVersions);
      if (normalizedVersions.length > 0) {
        const latestVersion =
          normalizedVersions.find((version) => version.isLatest) ??
          normalizedVersions[0];
        setLatestId(latestVersion?.id ?? "");
        setSelectedVersionId((current) => current || latestVersion?.id || "");
      }
      setLoading(false);
      return normalizedVersions;
    } catch (err) {
      if (isStale()) return "stale";
      const failure = loadErrorFromThrown(err);
      if (failure?.kind === "forbidden") setVersions([]);
      setLoadError(failure);
      // Null: the session ended and the auth redirect takes over.
      if (failure) setLoading(false);
      return null;
    }
  }, [propCatalogId, catalogId]);
  useEffect(() => {
    fetchVersions();
  }, [fetchVersions]);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth("/custom-fields?limit=100");
        if (!res.ok || cancelled) return;
        const payload = await res.json();
        const rows = asList(payload);
        if (Array.isArray(rows)) {
          setCustomFields(
            rows
              .map((r: Record<string, unknown>) => ({
                fieldKey: String(r.fieldKey ?? ""),
                name: String(r.name ?? r.fieldKey ?? ""),
              }))
              // Only offer keys matching the resolver's token grammar (see AddPackageModal).
              .filter((f: DeviceCustomField) =>
                /^[a-z][a-z0-9_]*$/.test(f.fieldKey),
              ),
          );
        }
      } catch {
        /* custom fields are optional for the variable picker */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const knownCustomKeys = useMemo(
    () => new Set(customFields.map((f) => f.fieldKey)),
    [customFields],
  );
  const knownVariableKeys = useMemo(
    () => new Set(tenantVariables.map((v) => v.key)),
    [tenantVariables],
  );
  const tokenErrors = useMemo(() => {
    const opts = {
      requireKnownCustomKeys: knownCustomKeys.size > 0,
      variableKeys: knownVariableKeys,
      requireKnownVariableKeys: knownVariableKeys.size > 0,
    };
    return [
      formState.downloadUrl,
      formState.silentInstallArgs,
      formState.silentUninstallArgs,
    ].flatMap((s) => findUnknownTokens(s, knownCustomKeys, opts));
  }, [
    formState.downloadUrl,
    formState.silentInstallArgs,
    formState.silentUninstallArgs,
    knownCustomKeys,
    knownVariableKeys,
  ]);
  const successExitCodesResult = useMemo(
    () => parseSuccessExitCodesText(formState.successExitCodesRaw),
    [formState.successExitCodesRaw],
  );
  const successExitCodesError = successExitCodesResult.ok
    ? null
    : "invalidToken" in successExitCodesResult
      ? i18n.t(
          "policies:software.softwareVersionManager.invalidSuccessExitCode",
          { token: successExitCodesResult.invalidToken },
        )
      : i18n.t(
          "policies:software.softwareVersionManager.tooManySuccessExitCodes",
        );
  const latestVersion = useMemo(
    () => versions.find((item) => item.id === latestId) ?? versions[0],
    [versions, latestId],
  );
  const selectedVersion = useMemo(
    () => versions.find((item) => item.id === selectedVersionId) ?? versions[0],
    [versions, selectedVersionId],
  );
  // Built-in integration packages (SentinelOne, Huntress) take their server
  // default template when the field is blank; the generic msiexec prefill
  // would fail server validation (e.g. missing {s1_site_token}).
  const prefillSilentArgs = (
    current: { silentInstallArgs: string; silentUninstallArgs: string },
    nextFileType: SoftwareFileType | null,
  ) => (integrationProvider ? {} : applySilentArgsPrefill(current, nextFileType));
  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setFormState((prev) => ({
      ...prev,
      file,
      fileName: file.name,
      // Auto-populate MSI silent args (retractable — see applySilentArgsPrefill).
      ...prefillSilentArgs(prev, deriveSoftwareFileTypeFromUrl(file.name)),
      ...applyOsHint(prev, file.name),
    }));
  };
  /** The URL source carries no filename, so the installer type has to come from
   *  the URL's extension or from the operator. Without it the server stores
   *  file_type NULL, the dispatcher falls back to 'exe', and the agent execs the
   *  installer directly — which is the bug this whole path exists to prevent. */
  const handleDownloadUrlChange = (value: string) => {
    setFormState((prev) => ({
      ...prev,
      downloadUrl: value,
      ...prefillSilentArgs(
        prev,
        prev.fileType || deriveSoftwareFileTypeFromUrl(value),
      ),
      // OS hint only when ADDING: on an existing version, empty supportedOs
      // means "all OS" at dispatch, so auto-checking one as a side effect of a
      // URL edit would silently narrow the version's targeting.
      ...(editingVersionId ? {} : applyOsHint(prev, value)),
    }));
  };
  const handleFileTypeChange = (value: "" | SoftwareFileType) => {
    setFormState((prev) => ({
      ...prev,
      fileType: value,
      ...prefillSilentArgs(
        prev,
        value || deriveSoftwareFileTypeFromUrl(prev.downloadUrl),
      ),
    }));
  };
  const inferredFileType = useMemo(
    () => deriveSoftwareFileTypeFromUrl(formState.downloadUrl),
    [formState.downloadUrl],
  );
  const editingEntry = editingVersionId
    ? versions.find((v) => v.id === editingVersionId)
    : undefined;
  // The type the server will end up with: an upload derives it from the
  // filename; the URL source honors the selector, else the URL (same rule as
  // AddPackageModal).
  const effectiveFileType: SoftwareFileType | null = formState.file
    ? deriveSoftwareFileTypeFromUrl(formState.fileName)
    : formState.fileType || inferredFileType;
  // On edit the PATCH cannot change the type, and the API judges args against
  // the STORED type, so that is what decides here.
  const argsHidden = editingEntry
    ? ARGS_HIDDEN_FILE_TYPES.has(editingEntry.fileType)
    : effectiveFileType !== null && ARGS_HIDDEN_FILE_TYPES.has(effectiveFileType);
  // Active scripts bind a version to its one OS (they pick the interpreter);
  // the PATCH route rejects any change, so the checkboxes lock.
  const osLocked = Boolean(
    editingEntry?.installScriptsEnabled && hasStoredScripts(editingEntry),
  );
  // Scripts are only validated where they are written: on add. An edit never
  // sends them, and the API checks the OS rule itself.
  const installSpecIssues: InstallSpecIssue[] = editingVersionId
    ? []
    : validateSoftwareVersionInstallSpec({
        fileType: effectiveFileType,
        supportedOs: formState.supportedOs,
        silentInstallArgs: argsHidden ? null : formState.silentInstallArgs,
        preInstallScript: formState.preInstallScript,
        postInstallScript: formState.postInstallScript,
      });
  const scriptsPayload = {
    preInstallScript: formState.preInstallScript.trim()
      ? formState.preInstallScript
      : undefined,
    postInstallScript: formState.postInstallScript.trim()
      ? formState.postInstallScript
      : undefined,
  };
  // Args on a type that takes none are never sent: omitted on create, and left
  // untouched (not cleared) on edit, since the installer ignores them anyway.
  const createArgs =
    argsHidden || !formState.silentInstallArgs
      ? undefined
      : formState.silentInstallArgs;
  const resetForm = () => {
    setFormState(EMPTY_FORM);
    setFieldErrors({});
    setFormError(undefined);
    setEditingVersionId("");
    if (fileInputRef.current) fileInputRef.current.value = "";
    setIsFormOpen(false);
    setAdvancedOpen(false);
  };
  /** Open the add form, seeded from the latest (or first) version so a
   *  routine "new release, same install shape" needs only a glance: version
   *  bumped, URL (with the old version substituted for the new one when
   *  embedded), args, architecture, OS and detection rules carried over.
   *  Release notes start empty. */
  const openAddForm = () => {
    setEditingVersionId("");
    const seed = versions.find((v) => v.id === latestId) ?? versions[0];
    const bumped = seed ? bumpVersionString(seed.version) : "";
    setFormState(
      seed
        ? {
            ...EMPTY_FORM,
            version: bumped,
            architecture: seed.architecture,
            fileType: asFileType(seed.fileType),
            downloadUrl: substituteVersionInUrl(
              seed.downloadUrl,
              seed.version,
              bumped,
            ),
            silentInstallArgs: seed.silentInstallArgs,
            silentUninstallArgs: seed.silentUninstallArgs,
            supportedOs: [...seed.supportedOs],
            detectionRules: seed.detectionRules.map((r) => ({ ...r })),
            successExitCodesRaw: formatSuccessExitCodes(seed.successExitCodes),
            // Only active scripts carry over: a routine new release must not
            // start running a dormant script as SYSTEM/root unasked.
            ...(seed.installScriptsEnabled
              ? {
                  preInstallScript: seed.preInstallScript ?? "",
                  postInstallScript: seed.postInstallScript ?? "",
                }
              : {}),
          }
        : EMPTY_FORM,
    );
    setAdvancedOpen(
      Boolean(
        seed &&
          (seed.silentUninstallArgs ||
            seed.detectionRules.length ||
            seed.successExitCodes.length),
      ),
    );
    if (fileInputRef.current) fileInputRef.current.value = "";
    setFieldErrors({});
    setFormError(undefined);
    setIsFormOpen(true);
  };
  const openEditForm = (entry: VersionEntry) => {
    setEditingVersionId(entry.id);
    setFormState({
      ...EMPTY_FORM,
      version: entry.version,
      architecture: entry.architecture,
      fileType: asFileType(entry.fileType),
      notes: entry.notes.join("\n"),
      downloadUrl: entry.downloadUrl,
      silentInstallArgs: entry.silentInstallArgs,
      silentUninstallArgs: entry.silentUninstallArgs,
      supportedOs: [...entry.supportedOs],
      detectionRules: entry.detectionRules.map((r) => ({ ...r })),
      successExitCodesRaw: formatSuccessExitCodes(entry.successExitCodes),
      preInstallScript: entry.preInstallScript ?? "",
      postInstallScript: entry.postInstallScript ?? "",
    });
    setAdvancedOpen(
      Boolean(
        entry.silentUninstallArgs ||
          entry.detectionRules.length ||
          entry.notes.length ||
          entry.successExitCodes.length,
      ),
    );
    if (fileInputRef.current) fileInputRef.current.value = "";
    setFieldErrors({});
    setFormError(undefined);
    setIsFormOpen(true);
  };

  // The same number can stand once for each architecture.
  const versionName = ({ version, architecture }: VersionEntry) =>
    versions.some((other) => other.version === version && other.architecture !== architecture)
      ? `${version} (${architecture})`
      : version;
  const confirmLatest = async () => {
    if (!latestQuestion || promoting) return;
    const { catalogId: askedCatalogId, versionId, version } = latestQuestion;
    const errorFallback = i18n.t(
      "policies:software.softwareVersionManager.failedToSetLatest",
    );
    setPromoting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(
            `/software/catalog/${askedCatalogId}/versions/${versionId}/promote`,
            { method: "POST" },
          ),
        errorFallback,
        successMessage: i18n.t(
          "policies:software.softwareVersionManager.latestChanged",
          { version },
        ),
      });
      setLatestId(versionId);
    } catch (err) {
      handleActionError(err, errorFallback);
    } finally {
      setPromoting(false);
      setLatestQuestion(null);
    }
    // Also after a refusal: the list may have changed under the question.
    void fetchVersions({ quiet: true });
  };
  const confirmDelete = async () => {
    if (!deleteQuestion || deleting) return;
    const { catalogId: askedCatalogId, versionId, version } = deleteQuestion;
    const errorFallback = i18n.t(
      "policies:software.softwareVersionManager.failedToDeleteVersion",
    );
    setDeleting(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(
            `/software/catalog/${askedCatalogId}/versions/${versionId}`,
            { method: "DELETE" },
          ),
        errorFallback,
        successMessage: i18n.t(
          "policies:software.softwareVersionManager.versionDeleted",
          { version },
        ),
      });
      setVersions((current) => current.filter((entry) => entry.id !== versionId));
      setSelectedVersionId((current) => (current === versionId ? latestId : current));
    } catch (err) {
      handleActionError(err, errorFallback);
    } finally {
      setDeleting(false);
      setDeleteQuestion(null);
    }
    // Also after a refusal: the list may have changed under the question.
    void fetchVersions({ quiet: true });
  };
  // Navigating away mid-upload must not leave the chunk loop running against a
  // component that no longer exists.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
    };
  }, []);
  // The form as it is now, for an answer that comes later.
  const openForm = useRef<{ version: string } | null>(null);
  openForm.current = isFormOpen && !editingVersionId ? { version: formState.version.trim() } : null;
  /** No clear answer said whether the version was added: the list says it, or
   *  cannot say it yet, because the server may still be at it. */
  const lookForAdded = async (attempt: AddAttempt) => {
    if (attempt.found) return;
    const mayBeAdded = i18n.t("policies:software.softwareVersionManager.versionMayBeAdded", {
      version: attempt.version,
    });
    if (!mountedRef.current) {
      showToast({ type: "warning", message: mayBeAdded });
      return;
    }
    const list = await fetchVersions({ quiet: true });
    if (list === "stale" || attempt.found) return;
    const added = list?.find((entry) =>
      !attempt.known.has(entry.id) && entry.version === attempt.version && entry.architecture === attempt.architecture);
    if (!added) {
      if (mountedRef.current) setUnclearAdd(attempt);
      else showToast({ type: "warning", message: mayBeAdded });
      return;
    }
    attempt.found = true;
    setUnclearAdd(null);
    setSelectedVersionId(added.id);
    showToast({
      type: "success",
      message: added.isLatest
        ? i18n.t("policies:software.softwareVersionManager.versionAdded", { version: added.version })
        : i18n.t("policies:software.softwareVersionManager.versionSaved", { version: added.version }),
    });
    // Its form would add the same version once more.
    if (openForm.current?.version === attempt.version) resetForm();
  };
  /** True only when OUR controller aborted — i.e. the user pressed Cancel or
   *  the component unmounted. The uploader's internal per-phase
   *  `AbortSignal.timeout` ceilings abort a different signal and surface as
   *  real failures, which is what we want: a timeout is not a cancel. */
  const wasUserCancelled = (controller: AbortController | null) =>
    controller !== null && controller.signal.aborted;
  /** Sends the form. Resolves to the saved version; to "unclear" when it may
   *  have been saved without an answer that says so; to null when it was not.
   *  The reason of a failure stands beside the submit button, and in a toast
   *  only when the form is gone. `attempt`: the version is new. */
  const sendVersion = async (
    request: () => Promise<Response>,
    errorFallback: string,
    successMessage: (saved: VersionEntry) => string,
    controller: AbortController | null = null,
    attempt: AddAttempt | null = null,
  ): Promise<VersionEntry | "unclear" | null> => {
    let uploadFailure: string | undefined;
    const isUnclear = (status: number, code: string | undefined, body: unknown) =>
      (attempt?.allSent ?? true) && isUnknownOutcome(status, code, body);
    try {
      const saved = await runAction<VersionEntry | null>({
        request: async () => {
          try {
            return await request();
          } catch (err) {
            // A cancel the user asked for is not a failure: an empty answer
            // that says nothing.
            if (wasUserCancelled(controller)) return new Response(null, { status: 204 });
            if (controller && err instanceof Error) uploadFailure = err.message;
            throw err;
          }
        },
        errorFallback,
        showRequestErrorDetail: controller !== null,
        suppressErrorToast: (status, code, body) =>
          wasUserCancelled(controller) || isUnclear(status, code, body)
          || (mountedRef.current && !(status === 403 && isTrustDenial(body))),
        // A completion that lands after the cancel is looked up in the list.
        parseSuccess: (data) => {
          if (wasUserCancelled(controller)) return null;
          const body = data as { data?: Record<string, unknown> } & Record<string, unknown>;
          return normalizeVersion(body.data ?? body, versions.length);
        },
        successMessage: (entry) => (entry ? successMessage(entry) : ""),
      });
      // An older read still under way must not take the change back.
      versionsReadSeq.current += 1;
      setLoading(false);
      if (saved === null && attempt?.allSent) return "unclear";
      return saved;
    } catch (err) {
      const unclear = err instanceof ActionError && isUnclear(err.status, err.code, err.body);
      const reason = uploadFailure ?? (err instanceof Error ? err.message : errorFallback);
      const signedOut = err instanceof ActionError && err.status === 401;
      const trustDenied = err instanceof ActionError && err.status === 403 && isTrustDenial(err.body);
      // Without a reason of its own, "failed" would say more than is known.
      if (!signedOut && !trustDenied && !(unclear && reason === errorFallback)) setFormError(reason);
      handleActionError(err, errorFallback);
      return unclear ? "unclear" : null;
    }
  };
  /** The added version is the latest one: the server makes it so. */
  const showAddedVersion = (added: VersionEntry) => {
    setVersions((prev) => [added, ...prev]);
    setLatestId(added.id);
    setSelectedVersionId(added.id);
    resetForm();
  };
  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    // Required-field / format feedback (#11606): never a silent no-op.
    const nextErrors: { version?: string; downloadUrl?: string } = {};
    if (!formState.version.trim()) {
      nextErrors.version = i18n.t(
        "policies:software.softwareVersionManager.versionRequired",
      );
    }
    if (!isValidDownloadUrl(formState.downloadUrl)) {
      nextErrors.downloadUrl = i18n.t(
        "policies:software.softwareVersionManager.downloadUrlInvalid",
      );
    }
    setFieldErrors(nextErrors);
    if (nextErrors.version) {
      versionInputRef.current?.focus();
      return;
    }
    if (nextErrors.downloadUrl) {
      downloadUrlWrapRef.current?.querySelector("input")?.focus();
      return;
    }
    if (!catalogId) return;
    if (!successExitCodesResult.ok) return;
    if (installSpecIssues.length > 0) return;
    setFormError(undefined);
    // Edit mode: metadata PATCH — no file handling, empty string clears.
    if (editingVersionId) {
      setSaving(true);
      // runaction-exempt: sendVersion hands this request to runAction.
      const updated = await sendVersion(
        () =>
          fetchWithAuth(
            `/software/catalog/${catalogId}/versions/${editingVersionId}`,
            {
              method: "PATCH",
              body: JSON.stringify({
                version: formState.version.trim(),
                architecture: formState.architecture,
                releaseNotes: formState.notes.trim() || null,
                downloadUrl: formState.downloadUrl.trim() || null,
                ...(argsHidden
                  ? {}
                  : { silentInstallArgs: formState.silentInstallArgs || null }),
                silentUninstallArgs: formState.silentUninstallArgs || null,
                supportedOs:
                  formState.supportedOs.length > 0 ? formState.supportedOs : null,
                detectionRules:
                  formState.detectionRules.length > 0
                    ? formState.detectionRules
                    : null,
                // Edit always sends the array — an empty one clears previously
                // declared codes (mirrors detectionRules' null-clears semantics
                // via an always-present value instead, per the API contract).
                successExitCodes: successExitCodesResult.ok
                  ? successExitCodesResult.codes
                  : [],
              }),
            },
          ),
        i18n.t("policies:software.softwareVersionManager.failedToUpdateVersion"),
        ({ version }) =>
          i18n.t("policies:software.softwareVersionManager.versionSaved", { version }),
      );
      setSaving(false);
      if (updated === "unclear") {
        setFormError(i18n.t("common:states.resultUnknown"));
        void fetchVersions({ quiet: true });
      } else if (updated) {
        setVersions((prev) =>
          prev.map((v) => (v.id === updated.id ? updated : v)),
        );
        resetForm();
      }
      return;
    }
    // Only the file branch is abortable; the metadata-only POST is a single
    // short request.
    const file = formState.file;
    const controller = file ? new AbortController() : null;
    uploadAbortRef.current = controller;
    const attempt: AddAttempt = {
      version: formState.version.trim(),
      architecture: formState.architecture,
      known: new Set(versions.map((entry) => entry.id)),
      allSent: !file,
    };
    attemptRef.current = attempt;
    setUnclearAdd(null);
    setCancelled(false);
    setSaving(true);
    setUploadProgress(0);
    // runaction-exempt: sendVersion below hands this request to runAction.
    const request = file
      ? // Chunked upload (#2951): each chunk is its own short request with a
        // fresh token, so a slow multi-hundred-MB upload can never outlive the
        // access-token TTL. Progress is real bytes acknowledged by the server.
        async () => withHttpStatus(await uploadPackageVersion({
          catalogId,
          file,
          metadata: {
            version: formState.version.trim(),
            architecture: formState.architecture,
            releaseNotes: formState.notes || undefined,
            silentInstallArgs: createArgs,
            ...scriptsPayload,
            silentUninstallArgs: formState.silentUninstallArgs || undefined,
            downloadUrl: formState.downloadUrl || undefined,
            supportedOs:
              formState.supportedOs.length > 0
                ? formState.supportedOs
                : undefined,
            detectionRules:
              formState.detectionRules.length > 0
                ? formState.detectionRules
                : undefined,
            successExitCodes:
              successExitCodesResult.ok && successExitCodesResult.codes.length > 0
                ? successExitCodesResult.codes
                : undefined,
          },
          onProgress: (sent, total) => {
            attempt.allSent = sent >= total;
            setUploadProgress(toPercent(sent, total));
          },
          signal: controller?.signal,
        }))
      : () => fetchWithAuth(`/software/catalog/${catalogId}/versions`, {
          method: "POST",
          body: JSON.stringify({
            version: formState.version.trim(),
            releaseNotes: formState.notes || undefined,
            architecture: formState.architecture,
            silentInstallArgs: createArgs,
            ...scriptsPayload,
            silentUninstallArgs: formState.silentUninstallArgs || undefined,
            downloadUrl: formState.downloadUrl || undefined,
            // Omitted on "auto" so the server infers from the URL.
            fileType: formState.fileType || undefined,
            supportedOs:
              formState.supportedOs.length > 0
                ? formState.supportedOs
                : undefined,
            detectionRules:
              formState.detectionRules.length > 0
                ? formState.detectionRules
                : undefined,
            successExitCodes:
              successExitCodesResult.ok && successExitCodesResult.codes.length > 0
                ? successExitCodesResult.codes
                : undefined,
          }),
        });
    const added = await sendVersion(
      request,
      file
        ? i18n.t("policies:software.softwareVersionManager.failedToUploadVersion")
        : i18n.t("policies:software.softwareVersionManager.failedToCreateVersion"),
      ({ version }) =>
        i18n.t("policies:software.softwareVersionManager.versionAdded", { version }),
      controller,
      attempt,
    );
    if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
    setSaving(false);
    setUploadProgress(0);
    if (added === "unclear") await lookForAdded(attempt);
    else if (added) showAddedVersion(added);
  };
  const handleCancelForm = () => {
    // Aborting BEFORE closing matters: closing unmounts the progress bar, so
    // without this the chunk loop would keep running invisibly and still push
    // a version into the list the user thinks they cancelled.
    const upload = uploadAbortRef.current;
    uploadAbortRef.current = null;
    upload?.abort();
    resetForm();
    if (!upload) return;
    setCancelled(true);
    // The upload may take a while to end; what the list says now is said now.
    if (attemptRef.current?.allSent) void lookForAdded(attemptRef.current);
  };
  const unclearNotice = unclearAdd && (
    <div
      role="status"
      data-testid="version-unclear"
      className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-400/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
    >
      <span>
        {i18n.t("policies:software.softwareVersionManager.versionMayBeAdded", { version: unclearAdd.version })}
      </span>
      <button
        type="button"
        onClick={() => void lookForAdded(unclearAdd)}
        className="inline-flex h-9 items-center justify-center rounded-md border bg-background px-3 text-sm font-medium text-foreground hover:bg-muted"
      >
        {i18n.t("policies:software.softwareVersionManager.checkVersionsAgain")}
      </button>
    </div>
  );
  // Every return below is the same region, so that Retry keeps focus.
  const regionLabel = i18n.t("policies:software.softwareVersionManager.versionHistory");
  const failedState = loadError && versions.length === 0 && (
    <LoadErrorState
      error={loadError}
      onRetry={() => void fetchVersions()}
      title={i18n.t("policies:software.softwareVersionManager.versionsFailedToLoad")}
      testId="software-versions-failed"
    />
  );
  if (loading) {
    return (
      <StateRegion label={regionLabel} className="space-y-6">
        <LoadingState
          layout="rows"
          label={i18n.t("policies:software.softwareVersionManager.loadingSoftwareVersions")}
          testId="software-versions-loading"
        />
      </StateRegion>
    );
  }
  // LOAD failures only: a rejected create/save keeps the form (and the typed
  // input) mounted and shows the error inline below.
  if (failedState && !isFormOpen) {
    return <StateRegion label={regionLabel} className="space-y-6">{failedState}</StateRegion>;
  }
  return (
    <StateRegion label={regionLabel} className="space-y-6">
      <div
        className={cn(
          "flex flex-col gap-4 sm:flex-row sm:items-center",
          embedded ? "sm:justify-end" : "sm:justify-between",
        )}
      >
        {!embedded && (
          <div>
            <h1 className="text-xl font-semibold tracking-tight">
              {i18n.t(
                "policies:software.softwareVersionManager.softwareVersionManager",
              )}
            </h1>
            <p className="text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.manageVersionHistoryLatestBuildsAndRelease",
              )}
            </p>
          </div>
        )}
        {/* Locked while a save/upload is in flight (same for the per-row Edit
            buttons): repurposing the shared form mid-upload would let the
            completing upload's resetForm() wipe whatever the user started
            typing. */}
        {builtinReadOnly ? (
          <p
            className="text-sm text-muted-foreground"
            data-testid="builtin-versions-readonly"
          >
            {i18n.t(
              "policies:software.softwareVersionManager.builtinVersionsReadOnly",
            )}
          </p>
        ) : canWrite && canDeploy && (
        <button
          type="button"
          disabled={saving}
          onClick={() => (isFormOpen ? handleCancelForm() : openAddForm())}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          {i18n.t("policies:software.softwareVersionManager.addVersion")}
          {isFormOpen ? (
            <ChevronUp className="h-4 w-4" />
          ) : (
            <ChevronDown className="h-4 w-4" />
          )}
        </button>
        )}
      </div>

      {!isFormOpen && unclearNotice}
      {isFormOpen && (
        <form
          onSubmit={handleSubmit}
          className="rounded-lg border bg-card p-6 shadow-xs"
        >
          {editingVersionId && (
            <p
              className="mb-4 text-sm font-medium"
              data-testid="version-form-editing"
            >
              {i18n.t("policies:software.softwareVersionManager.editingVersion")}
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor={`${fieldId}-version`} className="text-xs font-semibold uppercase text-muted-foreground">
                {i18n.t("policies:software.softwareVersionManager.version")}
              </label>
              <input
                id={`${fieldId}-version`}
                ref={versionInputRef}
                type="text"
                value={formState.version}
                aria-invalid={fieldErrors.version ? true : undefined}
                aria-describedby={fieldErrors.version ? "version-error" : undefined}
                onChange={(event) => {
                  setFieldErrors((prev) => ({ ...prev, version: undefined }));
                  setFormState((prev) => ({
                    ...prev,
                    version: event.target.value,
                  }));
                }}
                placeholder={i18n.t(
                  "policies:software.softwareVersionManager.eG100",
                )}
                className={`mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${fieldErrors.version ? "border-destructive/60" : ""}`}
              />
              {fieldErrors.version && (
                <p id="version-error" role="alert" className="mt-1 text-xs text-destructive">
                  {fieldErrors.version}
                </p>
              )}
            </div>
            <div>
              <label htmlFor={`${fieldId}-architecture`} className="text-xs font-semibold uppercase text-muted-foreground">
                {i18n.t(
                  "policies:software.softwareVersionManager.architecture",
                )}
              </label>
              <select
                id={`${fieldId}-architecture`}
                value={formState.architecture}
                onChange={(event) =>
                  setFormState((prev) => ({
                    ...prev,
                    architecture: event.target.value as Architecture,
                  }))
                }
                className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="x64">
                  {i18n.t("policies:software.softwareVersionManager.x64")}
                </option>
                <option value="arm64">
                  {i18n.t("policies:software.softwareVersionManager.arm64")}
                </option>
                <option value="x86">
                  {i18n.t("policies:software.softwareVersionManager.x86")}
                </option>
              </select>
            </div>
          </div>

          <div className="mt-4">
            <label className="text-xs font-semibold uppercase text-muted-foreground">
              {i18n.t("policies:software.softwareVersionManager.downloadURL")}
            </label>
            <div className="mt-2" ref={downloadUrlWrapRef}>
              <VariableInput
                value={formState.downloadUrl}
                invalid={Boolean(fieldErrors.downloadUrl)}
                aria-describedby={fieldErrors.downloadUrl ? "download-url-error" : undefined}
                onChange={(value) => {
                  setFieldErrors((prev) => ({ ...prev, downloadUrl: undefined }));
                  handleDownloadUrlChange(value);
                }}
                placeholder={i18n.t(
                  "policies:software.softwareVersionManager.httpsExampleComPackageV100",
                )}
                customFields={customFields}
                tenantVariables={tenantVariables}
              />
            </div>
            {fieldErrors.downloadUrl && (
              <p id="download-url-error" role="alert" className="mt-1 text-xs text-destructive">
                {fieldErrors.downloadUrl}
              </p>
            )}
            <p className="mt-1 text-xs text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.provideADirectDownloadURLOrUpload",
              )}{" "}
              <code className="font-mono">
                {'{{org.name}}'}
              </code>{" "}
              {i18n.t(
                "policies:software.softwareVersionManager.resolvePerOrganizationAtDeployTime",
              )}
            </p>
            {/* Only shown for the URL source: the upload path derives the type
                from the uploaded filename and needs no operator input. */}
            {!formState.file && (
              <div className="mt-3">
                <label
                  className="text-xs font-semibold uppercase text-muted-foreground"
                  htmlFor="version-file-type"
                >
                  {i18n.t(
                    "policies:software.softwareVersionManager.installerType",
                  )}
                </label>
                <select
                  id="version-file-type"
                  data-testid="version-file-type"
                  value={formState.fileType}
                  onChange={(e) =>
                    handleFileTypeChange(e.target.value as "" | SoftwareFileType)
                  }
                  // The PATCH route has no fileType: a version's type is fixed.
                  disabled={Boolean(editingVersionId)}
                  className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <option value="">
                    {inferredFileType
                      ? i18n.t(
                          "policies:software.softwareVersionManager.autoDetectedType",
                          { type: inferredFileType.toUpperCase() },
                        )
                      : i18n.t(
                          "policies:software.softwareVersionManager.autoDetectFromUrl",
                        )}
                  </option>
                  {SOFTWARE_FILE_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t.toUpperCase()}
                    </option>
                  ))}
                </select>
                {formState.downloadUrl.trim() !== "" &&
                  !formState.fileType &&
                  !inferredFileType && (
                    <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">
                      {i18n.t(
                        "policies:software.softwareVersionManager.installerTypeUndetected",
                      )}
                    </p>
                  )}
              </div>
            )}
          </div>

          <div className="mt-4">
            <span id={`${fieldId}-supportedOS`} className="text-xs font-semibold uppercase text-muted-foreground">
              {i18n.t("policies:software.softwareVersionManager.supportedOS")}
            </span>
            <div role="group" aria-labelledby={`${fieldId}-supportedOS`} className="mt-2 flex items-center gap-4">
              {[
                i18n.t("policies:software.softwareVersionManager.windows"),
                i18n.t("policies:software.softwareVersionManager.macOS"),
                i18n.t("policies:software.softwareVersionManager.linux"),
              ].map((os) => (
                <label
                  key={os}
                  className="inline-flex items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={formState.supportedOs.includes(os.toLowerCase())}
                    disabled={osLocked}
                    onChange={(event) => {
                      const value = os.toLowerCase();
                      setFormState((prev) => ({
                        ...prev,
                        supportedOs: event.target.checked
                          ? [...prev.supportedOs, value]
                          : prev.supportedOs.filter((o) => o !== value),
                      }));
                    }}
                    className="h-4 w-4 rounded border"
                  />
                  {os}
                </label>
              ))}
            </div>
          </div>

          {partnerWriteBlocked && (
            <p
              className="mt-4 text-xs text-amber-600 dark:text-amber-500"
              data-testid="partner-wide-requires-full-access"
            >
              {i18n.t(
                "policies:software.softwareVersionManager.partnerWideRequiresFullAccess",
              )}
            </p>
          )}

          {editingVersionId ? (
            /* The uploaded binary is immutable per version — replacing the
               installer means adding a new version, not editing this one. */
            <p className="mt-4 text-xs text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.replaceFileAddNewVersion",
              )}
            </p>
          ) : (
          <div className="mt-4">
            <label className="text-xs font-semibold uppercase text-muted-foreground">
              {i18n.t("policies:software.softwareVersionManager.packageFile")}
            </label>
            <div className="mt-2 flex items-center gap-3">
              <input
                ref={fileInputRef}
                type="file"
                accept=".msi,.exe,.dmg,.deb,.pkg,.zip"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                disabled={!uploadsEnabled || partnerWriteBlocked}
                title={
                  uploadsEnabled
                    ? undefined
                    : i18n.t(
                        "policies:software.softwareVersionManager.uploadsRequireS3Storage",
                      )
                }
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex h-10 items-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-background"
              >
                <Upload className="h-4 w-4" />
                {i18n.t("policies:software.softwareVersionManager.chooseFile")}
              </button>
              <span className="text-sm text-muted-foreground">
                {uploadsEnabled
                  ? formState.fileName ||
                    i18n.t(
                      "policies:software.softwareVersionManager.noFileSelectedMsiExeDmgDeb",
                    )
                  : i18n.t(
                      "policies:software.softwareVersionManager.uploadsRequireS3Storage",
                    )}
              </span>
            </div>
          </div>
          )}

          {argsHidden ? (
            <p className="mt-4 text-xs text-muted-foreground">
              {i18n.t("policies:software.addPackageModal.silentArgsNotUsedForType")}
            </p>
          ) : (
          <div className="mt-4">
            <label className="text-xs font-semibold uppercase text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.silentInstallArgs",
              )}
            </label>
            <div className="mt-2">
              <VariableInput
                value={formState.silentInstallArgs}
                onChange={(value) =>
                  setFormState((prev) => ({
                    ...prev,
                    silentInstallArgs: value,
                  }))
                }
                placeholder={i18n.t(
                  "policies:software.softwareVersionManager.eGMsiexecIFileQnNorestart",
                )}
                customFields={customFields}
                tenantVariables={tenantVariables}
              />
            </div>
            {integrationProvider && (
              <p
                className="mt-1 text-xs text-muted-foreground"
                data-testid="builtin-args-default"
              >
                {i18n.t(
                  "policies:software.softwareVersionManager.builtinArgsDefault",
                )}
              </p>
            )}
          </div>
          )}

          {!editingVersionId ? (
            <div className="mt-4">
              <InstallScriptsFields
                idPrefix="version"
                preInstallScript={formState.preInstallScript}
                postInstallScript={formState.postInstallScript}
                onPreInstallScriptChange={(value) =>
                  setFormState((prev) => ({ ...prev, preInstallScript: value }))
                }
                onPostInstallScriptChange={(value) =>
                  setFormState((prev) => ({ ...prev, postInstallScript: value }))
                }
                issues={installSpecIssues}
              />
            </div>
          ) : editingEntry && hasStoredScripts(editingEntry) ? (
            <div className="mt-4">
              <InstallScriptsFields
                idPrefix="version"
                preInstallScript={formState.preInstallScript}
                postInstallScript={formState.postInstallScript}
                readOnly
                notice={
                  <p
                    className="mt-1 text-xs text-muted-foreground"
                    data-testid="install-scripts-readonly"
                  >
                    {i18n.t(
                      "policies:software.softwareVersionManager.installScriptsReadOnlyOnEdit",
                    )}
                  </p>
                }
              />
            </div>
          ) : null}

          {/* Advanced disclosure mirrors AddPackageModal: uninstall args,
              detection rules and release notes stay out of the default view.
              (Install/uninstall args previously sat side-by-side with
              near-identical truncated placeholders and read as the same field
              rendered twice.) */}
          <div className="mt-4 border-t pt-3">
            <button
              type="button"
              onClick={() => setAdvancedOpen((open) => !open)}
              aria-expanded={advancedOpen}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
            >
              <ChevronDown
                className={cn(
                  "h-4 w-4 transition-transform",
                  advancedOpen && "rotate-180",
                )}
              />
              {i18n.t(
                "policies:software.softwareVersionManager.advancedOptions",
              )}
            </button>

            {advancedOpen && (
              <div className="mt-4 space-y-4">
                <div>
                  <label className="text-xs font-semibold uppercase text-muted-foreground">
                    {i18n.t(
                      "policies:software.softwareVersionManager.silentUninstallArgs",
                    )}
                  </label>
                  <div className="mt-2">
                    <VariableInput
                      value={formState.silentUninstallArgs}
                      onChange={(value) =>
                        setFormState((prev) => ({
                          ...prev,
                          silentUninstallArgs: value,
                        }))
                      }
                      placeholder={i18n.t(
                        "policies:software.softwareVersionManager.eGMsiexecXFileQnNorestart",
                      )}
                      customFields={customFields}
                      tenantVariables={tenantVariables}
                    />
                  </div>
                </div>

                <DetectionRulesEditor
                  rules={formState.detectionRules}
                  onChange={(detectionRules) =>
                    setFormState((prev) => ({ ...prev, detectionRules }))
                  }
                />

                <div>
                  <label
                    className="text-xs font-semibold uppercase text-muted-foreground"
                    htmlFor="version-success-exit-codes"
                  >
                    {i18n.t(
                      "policies:software.softwareVersionManager.additionalSuccessExitCodes",
                    )}
                  </label>
                  <input
                    id="version-success-exit-codes"
                    type="text"
                    value={formState.successExitCodesRaw}
                    onChange={(event) =>
                      setFormState((prev) => ({
                        ...prev,
                        successExitCodesRaw: event.target.value,
                      }))
                    }
                    placeholder={i18n.t(
                      "policies:software.softwareVersionManager.eG10001101",
                    )}
                    aria-invalid={successExitCodesError != null}
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  {successExitCodesError ? (
                    <p className="mt-1 text-xs text-destructive">
                      {successExitCodesError}
                    </p>
                  ) : (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {i18n.t(
                        "policies:software.softwareVersionManager.successExitCodesHelp",
                      )}
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor={`${fieldId}-releaseNotes`} className="text-xs font-semibold uppercase text-muted-foreground">
                    {i18n.t(
                      "policies:software.softwareVersionManager.releaseNotes",
                    )}
                  </label>
                  <textarea
                    id={`${fieldId}-releaseNotes`}
                    value={formState.notes}
                    onChange={(event) =>
                      setFormState((prev) => ({
                        ...prev,
                        notes: event.target.value,
                      }))
                    }
                    placeholder={i18n.t(
                      "policies:software.softwareVersionManager.oneItemPerLine",
                    )}
                    className="mt-2 u-min-h-px-96 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Shown for the whole file transfer, including at 0%. The old
              `uploadProgress > 0` gate would make the bar vanish whenever the
              server reset progress to 0 on a lost-state resync — precisely the
              moment the user most needs to see something is still happening. */}
          {saving && formState.file !== null && (
            <div className="mt-4" data-testid="version-upload-progress">
              <div className="h-2 w-full rounded-full bg-muted">
                <div
                  data-testid="version-upload-progress-bar"
                  className="h-2 rounded-full bg-primary transition-all duration-300"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {i18n.t("policies:software.softwareVersionManager.uploading")}
                {uploadProgress}%
              </p>
            </div>
          )}

          {formError && (
            <div
              role="alert"
              data-testid="version-form-error"
              className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {formError}
            </div>
          )}
          {unclearNotice}
          <div className="mt-4 flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="version-form-cancel"
              onClick={handleCancelForm}
              className="inline-flex h-9 items-center justify-center rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
            >
              {i18n.t("common:actions.cancel")}
            </button>
            <button
              type="submit"
              disabled={
                saving ||
                partnerWriteBlocked ||
                tokenErrors.length > 0 ||
                !successExitCodesResult.ok ||
                installSpecIssues.length > 0
              }
              className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {editingVersionId
                ? saving
                  ? i18n.t("policies:software.softwareVersionManager.saving")
                  : i18n.t("common:actions.save")
                : saving
                  ? formState.file
                    ? i18n.t(
                        "policies:software.softwareVersionManager.uploading",
                      )
                    : i18n.t("policies:software.softwareVersionManager.saving")
                  : formState.file
                    ? i18n.t(
                        "policies:software.softwareVersionManager.uploadSave",
                      )
                    : i18n.t(
                        "policies:software.softwareVersionManager.saveVersion",
                      )}
            </button>
          </div>
        </form>
      )}

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">
              {i18n.t(
                "policies:software.softwareVersionManager.versionHistory",
              )}
            </h2>
            <p className="text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.trackBuildsAndSetTheLatestPackage",
              )}
            </p>
          </div>
          {latestVersion && (
            <span className="inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium text-muted-foreground">
              <CheckCircle className="h-4 w-4 text-emerald-500" />
              {i18n.t("policies:software.softwareVersionManager.latest")}
              {latestVersion.version}
            </span>
          )}
        </div>

        {failedState ? <div className="mt-5">{failedState}</div> : (
        <>
        {loadError && (
          <div className="mt-5">
            <ReadFailed
              variant="warning"
              message={i18n.t("policies:software.softwareVersionManager.versionsStale")}
              onRetry={() => void fetchVersions()}
              testId="software-versions-stale"
            />
          </div>
        )}
        <div className="mt-5 overflow-x-auto rounded-md border">
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">
                  {i18n.t("policies:software.softwareVersionManager.version2")}
                </th>
                <th className="px-4 py-3">
                  {i18n.t(
                    "policies:software.softwareVersionManager.releaseDate",
                  )}
                </th>
                <th className="px-4 py-3">
                  {i18n.t(
                    "policies:software.softwareVersionManager.architecture2",
                  )}
                </th>
                <th className="px-4 py-3">{i18n.t("common:labels.type")}</th>
                <th className="px-4 py-3">
                  {i18n.t("policies:software.softwareVersionManager.latest2")}
                </th>
                <th className="px-4 py-3">
                  <span className="sr-only">
                    {i18n.t("common:actions.edit")}
                  </span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {versions.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-6 text-center text-sm text-muted-foreground"
                  >
                    {i18n.t(
                      "policies:software.softwareVersionManager.noVersionsFound",
                    )}
                  </td>
                </tr>
              ) : (
                versions.map((entry) => (
                  <tr key={entry.id} className="text-sm">
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => setSelectedVersionId(entry.id)}
                        className="text-left text-sm font-medium text-foreground hover:text-primary"
                      >
                        {i18n.t("policies:software.softwareVersionManager.v")}
                        {entry.version}
                      </button>
                      {hasInactiveStoredScripts(entry) && (
                        <p
                          className="mt-1 text-xs text-amber-600 dark:text-amber-500"
                          data-testid={`inactive-scripts-${entry.id}`}
                        >
                          {i18n.t(
                            "policies:software.softwareVersionManager.inactiveStoredScripts",
                          )}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {formatDate(entry.releaseDate, timezone)}
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded-full border px-2 py-1 text-xs font-medium text-muted-foreground">
                        {entry.architecture}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {entry.fileType ? entry.fileType.toUpperCase() : "—"}
                    </td>
                    <td className="px-4 py-3">
                      {entry.id === latestId ? (
                        <span className="text-xs font-medium text-muted-foreground">
                          {i18n.t(
                            "policies:software.softwareVersionManager.latest2",
                          )}
                        </span>
                      ) : !readOnly && canDeploy && (
                        <button
                          type="button"
                          data-testid={`version-set-latest-${entry.id}`}
                          disabled={saving || partnerWriteBlocked}
                          title={
                            partnerWriteBlocked
                              ? i18n.t(
                                  "policies:software.softwareVersionManager.partnerWideRequiresFullAccess",
                                )
                              : undefined
                          }
                          onClick={() =>
                            setLatestQuestion({
                              catalogId,
                              versionId: entry.id,
                              version: versionName(entry),
                              current: latestVersion ? versionName(latestVersion) : "",
                            })
                          }
                          className="whitespace-nowrap text-sm font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
                        >
                          {i18n.t(
                            "policies:software.softwareVersionManager.setAsLatest",
                          )}
                        </button>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      {!readOnly && (
                      <button
                        type="button"
                        data-testid={`version-edit-${entry.id}`}
                        disabled={saving}
                        onClick={() => openEditForm(entry)}
                        className="text-sm font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
                      >
                        {i18n.t("common:actions.edit")}
                      </button>
                      )}
                      {!readOnly && canDeploy && entry.id !== latestId && (
                        <button
                          type="button"
                          data-testid={`version-delete-${entry.id}`}
                          disabled={saving || partnerWriteBlocked || editingVersionId === entry.id}
                          title={
                            partnerWriteBlocked
                              ? i18n.t(
                                  "policies:software.softwareVersionManager.partnerWideRequiresFullAccess",
                                )
                              : undefined
                          }
                          onClick={() =>
                            setDeleteQuestion({
                              catalogId,
                              versionId: entry.id,
                              version: versionName(entry),
                            })
                          }
                          className="ml-4 text-sm font-medium text-destructive hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
                        >
                          {i18n.t("common:actions.delete")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        </>
        )}
      </div>

      {!embedded && selectedVersion && latestVersion && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex items-center gap-2">
              <Sparkles className="h-5 w-5 text-primary" />
              <h3 className="text-lg font-semibold">
                {i18n.t("policies:software.softwareVersionManager.whatSNew")}
              </h3>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.selectedReleaseHighlights",
              )}
            </p>
            <div className="mt-4 space-y-3">
              {selectedVersion.notes.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {i18n.t(
                    "policies:software.softwareVersionManager.noReleaseNotesForThisBuild",
                  )}
                </p>
              ) : (
                selectedVersion.notes.map((note) => (
                  <div key={note} className="flex items-start gap-2 text-sm">
                    <span className="mt-1 h-2 w-2 rounded-full bg-primary" />
                    <span>{note}</span>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex items-center gap-2">
              <Download className="h-5 w-5 text-primary" />
              <h3 className="text-lg font-semibold">
                {i18n.t(
                  "policies:software.softwareVersionManager.versionComparison",
                )}
              </h3>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {i18n.t(
                "policies:software.softwareVersionManager.compareTheSelectedBuildAgainstLatest",
              )}
            </p>

            <div className="mt-4 space-y-4">
              <div className="rounded-md border bg-muted/30 p-4">
                <p className="text-xs uppercase text-muted-foreground">
                  {i18n.t(
                    "policies:software.softwareVersionManager.latestBuild",
                  )}
                </p>
                <p className="mt-2 text-lg font-semibold">
                  {i18n.t("policies:software.softwareVersionManager.v2")}
                  {latestVersion.version}
                </p>
                <p className="text-sm text-muted-foreground">
                  {i18n.t("policies:software.softwareVersionManager.released")}
                  {formatDate(latestVersion.releaseDate, timezone)}
                </p>
              </div>
              <div
                className={cn(
                  "rounded-md border p-4",
                  selectedVersion.id === latestVersion.id
                    ? "bg-emerald-500/10 border-emerald-500/30"
                    : "bg-muted/30",
                )}
              >
                <p className="text-xs uppercase text-muted-foreground">
                  {i18n.t(
                    "policies:software.softwareVersionManager.selectedBuild",
                  )}
                </p>
                <p className="mt-2 text-lg font-semibold">
                  {i18n.t("policies:software.softwareVersionManager.v3")}
                  {selectedVersion.version}
                </p>
                <p className="text-sm text-muted-foreground">
                  {i18n.t("policies:software.softwareVersionManager.released2")}
                  {formatDate(selectedVersion.releaseDate, timezone)}
                </p>
                {selectedVersion.id === latestVersion.id && (
                  <p className="mt-2 text-xs text-emerald-600">
                    {i18n.t(
                      "policies:software.softwareVersionManager.upToDate",
                    )}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {latestQuestion && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={() => {
            if (!promoting) setLatestQuestion(null);
          }}
          onConfirm={() => void confirmLatest()}
          isLoading={promoting}
          title={i18n.t(
            "policies:software.softwareVersionManager.setLatestQuestion",
            { version: latestQuestion.version },
          )}
          message={i18n.t(
            "policies:software.softwareVersionManager.setLatestMeaning",
            { ...latestQuestion, name: packageName ?? latestQuestion.catalogId },
          )}
          confirmLabel={i18n.t("policies:software.softwareVersionManager.setAsLatest")}
          confirmTestId="version-latest-confirm-submit"
          dialogTestId="version-latest-confirm"
        >
          {packageManagers.length > 0 && (
            <p className="text-sm text-muted-foreground">
              {i18n.t("policies:software.softwareVersionManager.setLatestManaged", {
                managers: new Intl.ListFormat(i18n.language, { type: "disjunction" }).format(packageManagers),
              })}
            </p>
          )}
        </ConfirmDialog>
      )}
      {deleteQuestion && (
        <ConfirmDialog
          open
          variant="destructive"
          onClose={() => {
            if (!deleting) setDeleteQuestion(null);
          }}
          onConfirm={() => void confirmDelete()}
          isLoading={deleting}
          title={i18n.t(
            "policies:software.softwareVersionManager.deleteVersionQuestion",
            { version: deleteQuestion.version },
          )}
          message={i18n.t(
            "policies:software.softwareVersionManager.deleteVersionMeaning",
            { ...deleteQuestion, name: packageName ?? deleteQuestion.catalogId },
          )}
          confirmLabel={i18n.t("common:actions.delete")}
          confirmTestId="version-delete-confirm-submit"
          dialogTestId="version-delete-confirm"
        />
      )}
    </StateRegion>
  );
}
