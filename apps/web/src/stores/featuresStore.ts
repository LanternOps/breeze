import { useEffect } from 'react';
import { create } from 'zustand';
import {
  PARTNER_PREVIEWABLE_FEATURE_KEYS,
  effectivePreviewKeys,
  isHiddenFeatureKey,
  type HiddenFeatureKey,
} from '@breeze/shared';
import { fetchWithAuth } from './auth';
import { partnerPreviewsCache, subscribePartnerPreviewsCache } from '../lib/partnerPreviewsCache';
import { writePreviewHintCookie } from '../lib/previewHintCookie';

export interface Features {
  billing: boolean;
  support: boolean;
  aiOperatorTasks: boolean;
  aiAgentsSweepAct: boolean;
  /** #9939: the server's BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED switch. Off ⇒
   *  "Approve and always allow" can never render, so the approvals inbox skips
   *  its `GET /ai/agents/graduation` prefetch entirely. */
  aiAgentsPolicyDecide: boolean;
  /** Tool catalog W01 (#5216): the server's TOOL_SOURCES_ENABLED kill switch.
   *  Off ⇒ every /tool-sources route answers 404, so the nav item and pages
   *  must be hidden rather than linking to a dead surface. */
  toolSources: boolean;
  /** Tool catalog W3 (#5218): the server's FLOWS_ENABLED kill switch. Off ⇒
   *  every /flows route answers 404, so the nav item and pages are hidden. */
  flows: boolean;
  /** The server's PRE_ASSIGNMENT_ENROLLMENT_ENABLED platform switch. Off ⇒
   *  the Unassigned Devices nav entry and page are hidden. */
  preAssignmentEnrollment: boolean;
  /** The server's CALLER_VERIFICATION_ENABLED switch (#6354). Off ⇒ every
   *  caller-verification surface stays unmounted and makes no requests. */
  callerVerification: boolean;
  /** Partner sending domains (#9949): true only while the server has an
   *  EMAIL_DOMAINS_PROVIDER. Off ⇒ every /partner/sending-domains route
   *  answers 404, so the Sender Addresses tab stays hidden and is never probed. */
  sendingDomains: boolean;
  /** Vendor updates (#11249): the server's BREEZE_OEM_UPDATES_ENABLED master
   *  flag. Off ⇒ the Patches page has no Vendor updates tab and never reads
   *  GET /oem-updates/fleet. */
  vendorUpdates: boolean;
  /** Browser remote desktop (#9557): the server's BREEZE_BROWSER_DESKTOP_ENABLED
   *  rollout flag. Off ⇒ the in-browser desktop page and its entry points stay
   *  closed. Temporary; removed after the lab leg. */
  browserDesktop: boolean;
  /** OAuth sign-in for programs (MCP): the server's MCP_OAUTH_ENABLED. Undefined when
   *  nobody said: an older server, or a failed read. Only `false` means switched off. */
  mcpOAuth?: boolean;
}

export interface PartnerPreview {
  key: HiddenFeatureKey;
  enabledAt: string;
}

export interface CfAccessLoginConfig {
  enabled: boolean;
}

export interface RegistrationConfig {
  enabled: boolean;
}

export interface SoftwarePackagesConfig {
  uploadsEnabled: boolean;
}

interface FeaturesState {
  features: Features;
  cfAccessLogin: CfAccessLoginConfig;
  registration: RegistrationConfig;
  softwarePackages: SoftwarePackagesConfig;
  /** Hidden features available to this viewer: `serverPreviewFeatures` plus the
   *  signed-in partner's `partnerPreviews`, in registry order. Every reader
   *  (navigation, palette, badges, FeatureGate) reads this one list. Beta and GA
   *  features never read it. */
  previewFeatures: readonly HiddenFeatureKey[];
  /** Hidden features this server un-hides for everyone (`previewFeatures` on
   *  /config, set from BREEZE_PREVIEW_FEATURES). Empty until /config answers,
   *  and empty when it fails or an older API omits the field. */
  serverPreviewFeatures: readonly HiddenFeatureKey[];
  /** Previews a platform administrator switched on for the signed-in partner
   *  (GET /config/preview-features). Key and time only. Tied to the signed-in
   *  identity: emptied on every sign-in, sign-out and user change. */
  partnerPreviews: readonly PartnerPreview[];
  /** True once the read for the current identity answered or failed. */
  partnerPreviewsSettled: boolean;
  /** Mirrors the auth store's `isAuthenticated` (lib/partnerPreviewsCache). */
  partnerPreviewsSignedIn: boolean;
  /** The identity generation the partner previews belong to; changes on every reset. */
  partnerPreviewsGeneration: number;
  /** Reads the signed-in partner's previews once per identity. No request while signed out. */
  loadPartnerPreviews: () => Promise<void>;
  loaded: boolean;
  /** True only once /config answered and parsed. `loaded` is also true after a
   *  failed read (the defaults stand); a gate that can recover on its own,
   *  such as the sending-domains probe, reads this to tell the two apart. */
  configOk: boolean;
  load: () => Promise<void>;
  /** True while `reload` waits for its answer. */
  reloading: boolean;
  /** Reads `/config` again, also after a read that failed. What is known stands
   *  until the answer is there, so no gate closes meanwhile. A read in flight is
   *  joined and not raced, so no older answer comes after it; that read may have
   *  begun before this call. */
  reload: () => Promise<void>;
}

// aiOperatorTasks default CLOSED: this gates a write action that starts
// autonomous remediation on a customer machine, and the underlying server
// flags are off by default (decision D2). An unreachable or older /config
// (missing the field) must hide the "Delegate to Operator" button, never
// show it.
const DEFAULT_FEATURES: Features = { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false };
const DEFAULT_CF_ACCESS: CfAccessLoginConfig = { enabled: false };
// Default closed: until /config confirms registration is open we hide the
// registration UI rather than flash a link that may be disabled (#1308).
const DEFAULT_REGISTRATION: RegistrationConfig = { enabled: false };
// Default OPEN, unlike registration: if /config is unreachable (or an older
// API doesn't return the field) we must not gray out uploads that would work —
// worst case the user hits the same 503 the upload routes already return.
const DEFAULT_SOFTWARE_PACKAGES: SoftwarePackagesConfig = { uploadsEnabled: true };

// The read in flight, shared by every caller that asks before it settles: a
// page that mounts several gated surfaces at once (the partner settings page
// reads caller verification and sending domains) issues one /config, not one
// per gate (#9949). Cleared on settle, so a later reset-and-load reads again.
let inflight: Promise<void> | null = null;

// The partner-previews read in flight, and the generation whose read settled.
// Both are bound to `partnerPreviewsCache.generation`: one read per identity,
// and a failed read is not retried until the identity changes.
let partnerInflight: { generation: number; promise: Promise<void> } | null = null;
let partnerSettledGeneration: number | null = null;

/** The grants in a /config/preview-features body, or null when the body is malformed. Only keys in this
 *  build's previewable list survive: a key a newer API grants but this build cannot check stays hidden. */
function parsePartnerPreviews(body: unknown): PartnerPreview[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const list = (body as { partnerPreviews?: unknown }).partnerPreviews;
  if (!Array.isArray(list)) return null;
  const out: PartnerPreview[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { key, enabledAt } = entry as { key?: unknown; enabledAt?: unknown };
    if (!isHiddenFeatureKey(key) || !PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key)) continue;
    if (typeof enabledAt !== 'string') continue;
    // Only key and time: a field the server should never send (a reason, who) is not kept.
    out.push({ key, enabledAt });
  }
  return out;
}

function unionOf(
  server: readonly HiddenFeatureKey[],
  partner: readonly PartnerPreview[],
): HiddenFeatureKey[] {
  return effectivePreviewKeys(server, partner.map((preview) => preview.key), PARTNER_PREVIEWABLE_FEATURE_KEYS);
}

export const useFeaturesStore = create<FeaturesState>()((set, get) => {
  const readConfig = async (): Promise<void> => {
    try {
      const res = await fetchWithAuth('/config', { method: 'GET' });
      if (!res.ok) {
        console.error('[features] /config fetch failed:', { status: res.status });
        set({ loaded: true, configOk: false });
        return;
      }
      const data = (await res.json()) as {
        features?: Partial<Features>;
        cfAccessLogin?: Partial<CfAccessLoginConfig>;
        registration?: Partial<RegistrationConfig>;
        softwarePackages?: Partial<SoftwarePackagesConfig>;
        previewFeatures?: unknown;
      };
      set({
        features: {
          billing: !!data.features?.billing,
          support: !!data.features?.support,
          aiOperatorTasks: !!data.features?.aiOperatorTasks,
          aiAgentsSweepAct: data.features?.aiAgentsSweepAct === true,
          // Default CLOSED: an older or unreachable /config skips the prefetch.
          aiAgentsPolicyDecide: data.features?.aiAgentsPolicyDecide === true,
          // Default CLOSED, like aiOperatorTasks: an older or unreachable
          // /config must hide a surface that authors credentials reaching
          // customer systems, never flash it.
          toolSources: !!data.features?.toolSources,
          // Default CLOSED: only an exact boolean true mounts the Flows surface.
          flows: data.features?.flows === true,
          // Default CLOSED: an older or unreachable /config hides the surface.
          preAssignmentEnrollment: data.features?.preAssignmentEnrollment === true,
          // Default CLOSED: only an exact boolean true mounts the feature.
          callerVerification: data.features?.callerVerification === true,
          // Default CLOSED: an older or unreachable /config hides the tab and
          // skips the list read that would 404.
          sendingDomains: data.features?.sendingDomains === true,
          // Default CLOSED: an older or unreachable /config hides the tab.
          vendorUpdates: data.features?.vendorUpdates === true,
          // Default CLOSED: only an exact boolean true opens the browser desktop.
          browserDesktop: data.features?.browserDesktop === true,
          // No default: an older server says nothing, and the reader then asks the address itself.
          mcpOAuth: typeof data.features?.mcpOAuth === 'boolean' ? data.features.mcpOAuth : undefined,
        },
        cfAccessLogin: {
          enabled: !!data.cfAccessLogin?.enabled,
        },
        registration: {
          enabled: !!data.registration?.enabled,
        },
        softwarePackages: {
          // Missing field (older API) keeps the open default.
          uploadsEnabled: data.softwarePackages?.uploadsEnabled !== false,
        },
        loaded: true,
        configOk: true,
      });
      // Only registry hidden keys survive: a beta, GA or unknown name the
      // server sends changes nothing in the web.
      const serverPreviewFeatures = Array.isArray(data.previewFeatures)
        ? data.previewFeatures.filter(isHiddenFeatureKey)
        : [];
      set((state) => ({
        serverPreviewFeatures,
        previewFeatures: unionOf(serverPreviewFeatures, state.partnerPreviews),
      }));
    } catch (err) {
      console.error('[features] /config fetch failed:', err instanceof Error ? err.message : err);
      set({ loaded: true, configOk: false });
    }
  };

  /** The read in flight, or a new one. It never rejects. */
  const readOnce = (): Promise<void> => {
    inflight ??= readConfig().finally(() => {
      inflight = null;
      set({ reloading: false });
    });
    return inflight;
  };

  const readPartnerPreviews = async (generation: number): Promise<void> => {
    let previews: PartnerPreview[] = [];
    try {
      const res = await fetchWithAuth('/config/preview-features', { method: 'GET' });
      if (res.ok) {
        const parsed = parsePartnerPreviews(await res.json());
        if (parsed) previews = parsed;
        else console.error('[features] /config/preview-features answered a malformed body');
      } else if (res.status !== 404) {
        // 404: an older API without the route, which means no partner previews.
        console.error('[features] /config/preview-features fetch failed:', { status: res.status });
      }
    } catch (err) {
      console.error('[features] /config/preview-features fetch failed:', err instanceof Error ? err.message : err);
    }
    // Read for an identity that has since changed: drop it.
    if (generation !== partnerPreviewsCache.generation) return;
    partnerSettledGeneration = generation;
    set((state) => ({
      partnerPreviews: previews,
      partnerPreviewsSettled: true,
      previewFeatures: unionOf(state.serverPreviewFeatures, previews),
    }));
    // The page hint lists only what this partner was granted (a failed read clears it). It lets
    // the web server serve a preview page's shell; the page's own check still decides.
    writePreviewHintCookie(previews.map((preview) => preview.key));
  };

  // Every identity change (and sign-in or sign-out) lands here synchronously,
  // before anything renders for the next identity.
  let seenGeneration = partnerPreviewsCache.generation;
  subscribePartnerPreviewsCache(() => {
    const generation = partnerPreviewsCache.generation;
    const signedIn = partnerPreviewsCache.signedIn;
    if (generation === seenGeneration) {
      set({ partnerPreviewsSignedIn: signedIn });
      return;
    }
    seenGeneration = generation;
    partnerInflight = null;
    // The preview hint cookie was already cleared by lib/partnerPreviewsCache before this ran.
    set((state) => ({
      partnerPreviewsGeneration: generation,
      partnerPreviews: [],
      partnerPreviewsSettled: false,
      partnerPreviewsSignedIn: signedIn,
      previewFeatures: unionOf(state.serverPreviewFeatures, []),
    }));
  });

  return {
    features: DEFAULT_FEATURES,
    cfAccessLogin: DEFAULT_CF_ACCESS,
    registration: DEFAULT_REGISTRATION,
    softwarePackages: DEFAULT_SOFTWARE_PACKAGES,
    previewFeatures: [],
    serverPreviewFeatures: [],
    partnerPreviews: [],
    partnerPreviewsSettled: false,
    partnerPreviewsSignedIn: partnerPreviewsCache.signedIn,
    partnerPreviewsGeneration: partnerPreviewsCache.generation,
    loadPartnerPreviews: () => {
      if (!partnerPreviewsCache.signedIn) return Promise.resolve();
      const generation = partnerPreviewsCache.generation;
      if (partnerSettledGeneration === generation) return Promise.resolve();
      if (partnerInflight?.generation === generation) return partnerInflight.promise;
      const promise = readPartnerPreviews(generation).finally(() => {
        if (partnerInflight?.generation === generation) partnerInflight = null;
      });
      partnerInflight = { generation, promise };
      return promise;
    },
    loaded: false,
    configOk: false,
    load: () => {
      if (get().loaded) return Promise.resolve();
      return readOnce();
    },
    reloading: false,
    reload: () => {
      set({ reloading: true });
      return readOnce();
    },
  };
});

export function useFeatures(): Features {
  return useFeaturesStore((s) => s.features);
}

/** How long a sign-in that redirects to a requested page waits for the partner previews read. */
export const PARTNER_PREVIEWS_SIGN_IN_WAIT_MS = 1500;

/**
 * Starts (or joins) the signed-in partner's previews read and resolves once it settles or after
 * `limitMs`, whichever is first. Never rejects. A sign-in that redirects to a requested page awaits
 * this so the preview hint cookie is written before the web server renders that page. Resolves at
 * once while signed out. On timeout the read keeps going and still writes the hint when it lands.
 */
export function waitForPartnerPreviews(limitMs = PARTNER_PREVIEWS_SIGN_IN_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), limitMs); });
  const read = useFeaturesStore.getState().loadPartnerPreviews().then(
    () => 'settled' as const,
    (err: unknown) => {
      // readPartnerPreviews catches its own failures; this only keeps the redirect going.
      console.error('[features] partner previews read failed before redirect:', err instanceof Error ? err.message : err);
      return 'settled' as const;
    },
  );
  return Promise.race([read, limit])
    .then((outcome) => {
      // Without this, a page that answers "page not found" once after sign-in looks like "not granted".
      if (outcome === 'timeout') {
        console.warn(`[features] partner previews read still pending after ${limitMs}ms; redirecting without the preview hint`);
      }
    })
    .finally(() => clearTimeout(timer));
}

/**
 * The signed-in shell's read (AuthOverlay, mounted on every signed-in page): reads the partner's
 * previews once per identity, so the preview hint is written on the first page after sign-in even
 * when that page asks for no partner-previewable key. `ready` is true once the session has its
 * access token. No request while signed out; none when the store already holds this identity's
 * answer (loadPartnerPreviews keeps one read per identity, failed reads included).
 */
export function usePartnerPreviewsForSession(ready: boolean): void {
  const signedIn = useFeaturesStore((s) => s.partnerPreviewsSignedIn);
  const generation = useFeaturesStore((s) => s.partnerPreviewsGeneration);
  const loadPartnerPreviews = useFeaturesStore((s) => s.loadPartnerPreviews);
  // `generation` is a dependency so a new identity on this document reads again while the shell stays mounted.
  useEffect(() => {
    if (ready && signedIn) void loadPartnerPreviews();
  }, [ready, signedIn, generation, loadPartnerPreviews]);
}

// useRegistrationGate ensures the runtime /config is loaded and reports whether
// self-service registration is open. `loaded` lets callers distinguish
// "not yet known" from "known disabled" so they can avoid flashing the
// registration UI before the answer arrives (#1308).
//
// `active` (default true), like usePackageUploadsGate's, defers the /config
// fetch until the caller says so — PartnerRegisterPage (sweep paper cut #1)
// passes `active: false` while it is still resolving whether an
// already-signed-in visitor should be redirected to the dashboard instead,
// so /config's fetchWithAuth call can't race that page's own session check.
export function useRegistrationGate(active = true): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.registration.enabled);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);
  return { enabled, loaded };
}

// useAiOperatorTasksGate ensures the runtime /config is loaded and reports
// whether the "Delegate to Operator" action should be shown. `loaded` lets
// callers distinguish "not yet known" from "known disabled" so they can avoid
// flashing the button before the answer arrives (W08 of #5205, #5246).
export function useAiOperatorTasksGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.aiOperatorTasks);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}

// #9939: whether policy-decide is on, i.e. whether the approvals inbox's
// "Approve and always allow" affordance can exist at all. `loaded` lets the
// caller hold its graduation prefetch until the answer is known rather than
// firing it optimistically and discarding the result.
export function useAiAgentsPolicyDecideGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.aiAgentsPolicyDecide);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}

// Whether software package file uploads are possible (S3 storage configured on
// the server). Defaults open until /config says otherwise — see
// DEFAULT_SOFTWARE_PACKAGES above. Pass `active: false` to defer the /config
// fetch until the consuming surface is actually shown (e.g. a closed modal).
export function usePackageUploadsGate(active = true): {
  enabled: boolean;
  loaded: boolean;
} {
  const enabled = useFeaturesStore((s) => s.softwarePackages.uploadsEnabled);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);
  return { enabled, loaded };
}

// useToolSourcesGate ensures the runtime /config is loaded and reports whether
// the Tool Sources surface exists on this deployment (#5216 W01). `loaded`
// lets callers distinguish "not yet known" from "known disabled".
export function useToolSourcesGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.toolSources);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}

// useFlowsGate ensures the runtime /config is loaded and reports whether the
// Flows surface exists on this deployment (#5218). `loaded` lets callers
// distinguish "not yet known" from "known disabled".
export function useFlowsGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.flows);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}

// usePreAssignmentGate ensures the runtime /config is loaded and reports
// whether the Unassigned Devices surface is shown on this deployment
// (PRE_ASSIGNMENT_ENROLLMENT_ENABLED). `loaded` distinguishes "not yet known"
// from "known disabled".
export function usePreAssignmentGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.preAssignmentEnrollment);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}

// useVendorUpdatesGate ensures the runtime /config is loaded and reports whether
// the Patches page's Vendor updates tab exists on this deployment (#11249).
// `loaded` distinguishes "not yet known" from "known disabled".
export function useVendorUpdatesGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.vendorUpdates);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}

// useBrowserDesktopGate ensures the runtime /config is loaded and reports
// whether the browser remote desktop is on for this server (#9557). `loaded`
// distinguishes "not yet known" from "known disabled"; a failed read is disabled.
export function useBrowserDesktopGate(): { enabled: boolean; loaded: boolean } {
  const enabled = useFeaturesStore((s) => s.features.browserDesktop);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    void load();
  }, [load]);
  return { enabled, loaded };
}
