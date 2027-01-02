// "Open Web UI" popover: pick one of the pages that the scan found (or, on the
// device page only, type another port), a bridge agent and whether to accept
// a certificate that cannot be verified, then POST /tunnels/proxy-connect and open the result
// in a new tab. When the browser blocks that tab, the panel stays and holds a
// link to it. Owns its own focus-trap/outside-click/escape wiring since
// it's the one control on this page complex enough to need it.

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { Globe, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchFromAgentOwner } from '../../../lib/agentOwnerFetch';
import { usePermissions } from '../../../lib/permissions';
import { useAuthStore } from '../../../stores/auth';
import { runAction, ActionError } from '../../../lib/runAction';
import { showToast } from '../../shared/Toast';
import { buildRemoteProxyPageUrl } from '@/lib/remoteTunnelUrls';
import { useClickOutside } from '../../../hooks/useClickOutside';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import HelpTooltip from '../../shared/HelpTooltip';
import { formatLastSeen } from '@/lib/formatTime';
import type { WebPage } from '@breeze/shared';
import { defaultSchemeForPort } from '../../discovery/portCatalog';
import { formatTimestamp } from './format';
import { isOldSighting } from './lastSeen';
import type { AgentSearchResult, DeviceOption, MoreAgents } from './types';

/** The small trigger, shared with the row button that loads the asset first. */
export const WEB_UI_PILL_CLASS =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';

const PANEL_WIDTH = 288; // w-72
const PANEL_HEIGHT = 420;
const EDGE = 8;
const GAP = 4;

/**
 * Where the panel goes in the viewport: below its trigger, or above it when there is more room there.
 * Never higher than that room: on a low screen its content scrolls, so that Connect stays within reach.
 */
function panelStyle(trigger: DOMRect, align: 'left' | 'right'): CSSProperties {
  const wanted = align === 'left' ? trigger.left : trigger.right - PANEL_WIDTH;
  const left = Math.max(EDGE, Math.min(wanted, window.innerWidth - PANEL_WIDTH - EDGE));
  const below = window.innerHeight - trigger.bottom;
  const above = below < PANEL_HEIGHT && trigger.top > below;
  // The whole window at most: a trigger that was scrolled out of it has more "room" than that.
  const maxHeight = Math.min((above ? trigger.top : below) - GAP, window.innerHeight - EDGE) - EDGE;
  return above
    ? { left, maxHeight, bottom: window.innerHeight - trigger.top + GAP }
    : { left, maxHeight, top: trigger.bottom + GAP };
}

/** The API gives a tunnel without a visitor up after 10 minutes (PROXY_IDLE_EXPIRY_MS in routes/tunnels.ts). */
const LINK_LIFE_MS = 10 * 60_000 - 30_000;

type TunnelPage = { href: string; until: number };

/**
 * Tunnels whose tab the browser blocked, by person and request: the same
 * request opens the same tunnel until it has run out. Not state of the panel,
 * which a list row takes away when it closes.
 */
const unopened = new Map<string, TunnelPage>();

/** Tunnels on their way. A second press for the same one waits for it, and `opener` is the press that opens it. */
const making = new Map<string, { page: Promise<TunnelPage>; opener: object }>();

/** The trigger of the `other` variant: always there on a device page, so it can take the focus of a trigger that went. */
const otherPortTriggerId = (assetId: string) => `proxy-other-port-trigger-${assetId}`;

const pageKey = (page: WebPage) => `${page.port}/${page.scheme}`;
const pageLabel = (port: number, scheme: WebPage['scheme']) => `${port} · ${scheme.toUpperCase()}`;

/** As POST /tunnels/proxy-connect asks. False until it is known. */
export function useMayOpenWebUi(): boolean {
  const { can } = usePermissions();
  return can('devices', 'execute') && can('remote', 'access');
}

// Bridge default is `suggestedBridgeDeviceId` (the discovering agent) — NEVER
// `linkedDeviceId` (identity link), which would be a loopback.
export function ProxyConnectPopover({
  assetId,
  assetIp,
  pages,
  port: uncheckedPort,
  lastSeenAt,
  timezone,
  suggestedBridgeDeviceId,
  devices,
  devicesError,
  onRetryDevices,
  moreAgents = null,
  onAnnounce,
  variant = 'pill',
  defaultOpen = false,
  onOpenChange,
  focusFallback,
}: {
  assetId: string;
  assetIp: string;
  /** The found pages to choose from (`findWebPages`). Not for `other`, which has a port field instead. */
  pages?: readonly WebPage[];
  /** In place of `pages`: one port that no scan has looked at. */
  port?: number;
  /** When the device was last seen; shown at Connect once it is more than a day ago. */
  lastSeenAt?: string | null;
  timezone?: string;
  suggestedBridgeDeviceId: string | null;
  devices: DeviceOption[];
  // True when the most recent bridge-device fetch failed — distinct from a
  // successful fetch that just found zero online agents, so the popover can
  // tell an operator to retry instead of implying no agent will ever work.
  devicesError: boolean;
  onRetryDevices: () => void;
  /** Set when `devices` does not hold every online agent. */
  moreAgents?: MoreAgents | null;
  // Posts a message to the page's shared polite live region — used here to
  // tell screen reader users the web UI opened in a new tab, since that
  // outcome is otherwise silent (no visible page change to announce it).
  onAnnounce: (message: string) => void;
  // 'pill' — the small trigger on an open port's row.
  // 'header' — labeled page-level action, for the pages the scan found.
  // 'other' — the quieter page-level action beside it, with an empty port
  // field, for a port that the scan does not cover.
  // 'row' — the small trigger on a list row. Its panel is placed in the
  // viewport, because a list table scrolls and would cut it off.
  variant?: 'pill' | 'header' | 'other' | 'row';
  // Open on mount: the press that asked for the panel came before its data.
  defaultOpen?: boolean;
  // Told after the panel opened, and after it closed and the focus went back:
  // whoever draws this keeps it mounted in between, whatever a refresh brings.
  onOpenChange?: (open: boolean) => void;
  // Where the focus goes on close when a refresh took the trigger away.
  // "Other port" of the same page otherwise.
  focusFallback?: () => HTMLElement | null | undefined;
}) {
  const { t } = useTranslation('devices');
  const [open, setOpen] = useState(defaultOpen);
  // The panel is about one asset: a choice made in it is not one for the next.
  const openedFor = useRef(assetId);
  useEffect(() => {
    if (openedFor.current === assetId) return;
    openedFor.current = assetId;
    setOpen(false);
    setPickedId(null);
    setTypedAgent(null);
  }, [assetId]);
  const mayConnect = useMayOpenWebUi();
  const portTyped = variant === 'other';
  // The pages as they were when the panel opened: a background refresh must
  // not change the choice under the operator's hands.
  const choices = useRef<readonly WebPage[]>([]);
  if (!open || choices.current.length === 0) {
    choices.current = pages
      ?? (uncheckedPort === undefined ? [] : [{ port: uncheckedPort, scheme: defaultSchemeForPort(uncheckedPort), confirmed: false }]);
  }
  const [picked, setPicked] = useState<string | null>(null);
  const [portText, setPortText] = useState('');
  useEffect(() => {
    if (open) return;
    setPicked(null);
    setPortText('');
  }, [open]);
  const page = portTyped
    ? undefined
    : choices.current.find((p) => pageKey(p) === picked) ?? choices.current[0];
  const hasPageChoice = !portTyped && choices.current.length > 1;
  const port = page?.port ?? Number(portText);
  const containerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [fixedStyle, setFixedStyle] = useState<CSSProperties>();
  useLayoutEffect(() => {
    if (!open || variant === 'pill') return;
    const place = () => {
      if (triggerRef.current) setFixedStyle(panelStyle(triggerRef.current.getBoundingClientRect(), variant === 'row' ? 'right' : 'left'));
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open, variant]);
  // The control "move focus on open" targets first: the page or port
  // field when there is one, else the bridge picker (select or combobox input) — NOT
  // just "whatever's first in the DOM", since the "through agent" field's
  // HelpTooltip button sits ahead of it there. Only used for that; the
  // Tab-trap below still walks every real focusable, HelpTooltip included.
  const primaryControlRef = useRef<HTMLElement>(null);
  useClickOutside(open, containerRef, () => setOpen(false));
  useEscapeClose(open, () => setOpen(false));

  // Stable per-instance ids (this component renders once per web port plus
  // twice in the header, so assetId+variant+port
  // keeps them unique — the same scheme the scheme/bridge-combobox ids below
  // already use).
  const idSuffix = `${assetId}-${variant}${variant === 'pill' ? `-${choices.current[0]?.port}` : ''}`;
  const titleId = `proxy-popover-title-${idSuffix}`;
  const popoverId = `proxy-popover-${idSuffix}`;
  const portFieldId = `proxy-port-${idSuffix}`;
  const notVerifiedId = `proxy-not-verified-${idSuffix}`;
  const lastSeenId = `proxy-last-seen-${idSuffix}`;

  // Every focusable control inside the open panel, in DOM order — reused for
  // both "move focus in on open" and the Tab-trap below so the two can never
  // disagree about what's focusable.
  const getFocusable = useCallback((): HTMLElement[] => {
    const panel = panelRef.current;
    if (!panel) return [];
    return Array.from(
      panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
  }, []);

  // Move focus into the popover when it opens (the page or port field when
  // there is one, else the bridge picker); restore
  // it to the trigger on every close path EXCEPT one: when focus already left
  // the popover on its own (see the focusout handler below), restoring here
  // would fight the user's own Tab navigation by yanking focus back in.
  const callbacks = useRef({ onOpenChange, focusFallback });
  callbacks.current = { onOpenChange, focusFallback };
  const wasOpenRef = useRef(false);
  const focusAlreadyMovedRef = useRef(false);
  useEffect(() => {
    if (open) {
      const focusables = getFocusable();
      (primaryControlRef.current ?? focusables[0] ?? panelRef.current)?.focus();
    } else if (wasOpenRef.current) {
      if (focusAlreadyMovedRef.current) {
        focusAlreadyMovedRef.current = false;
      } else {
        (triggerRef.current ?? callbacks.current.focusFallback?.() ?? document.getElementById(otherPortTriggerId(assetId)))?.focus();
      }
    }
    if (wasOpenRef.current !== open) callbacks.current.onOpenChange?.(open);
    wasOpenRef.current = open;
    // Not `assetId`: another asset closes the panel, and that change of `open` runs this.
  }, [open, getFocusable]);

  // This is a non-modal dialog (`aria-modal="false"`) — it must not hard-trap
  // Tab like a modal would. Instead, close it the moment focus leaves both
  // the panel and the trigger (a real Tab off the last control, or a click on
  // something else entirely), restoring nothing since focus has already
  // moved to wherever the user sent it.
  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;
    const handleFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      // No related target means focus fell to <body>, not to another
      // control: Chrome fires this when the focused element is disabled
      // (Connect, the moment it's pressed) or unmounted (Escape close).
      // Neither is the user leaving, so ignore it — real clicks elsewhere
      // are already handled by useClickOutside.
      if (!next) return;
      if (container.contains(next)) return;
      focusAlreadyMovedRef.current = true;
      setOpen(false);
    };
    container.addEventListener('focusout', handleFocusOut);
    return () => container.removeEventListener('focusout', handleFocusOut);
  }, [open]);

  const onlineDevices = useMemo(() => devices.filter((d) => d.online), [devices]);

  // Prefer the discovering agent when it's online; else the first online
  // device (same fallback the old AssetDetailModal proxy section used).
  const defaultDeviceId = useMemo(() => {
    if (suggestedBridgeDeviceId && onlineDevices.some((d) => d.id === suggestedBridgeDeviceId)) {
      return suggestedBridgeDeviceId;
    }
    return onlineDevices[0]?.id ?? '';
  }, [suggestedBridgeDeviceId, onlineDevices]);

  // The agent that a person chose. It is kept while it is on the list.
  const [pickedId, setPickedId] = useState<string | null>(null);
  const chosen = onlineDevices.find((d) => d.id === pickedId) ?? onlineDevices.find((d) => d.id === defaultDeviceId);

  // A suggested bridge that isn't in the online list (still loading, or
  // truly offline) leaves the select on an arbitrary first entry — never
  // silent about it when there's more than one candidate to guess wrong
  // between (a single candidate has no real ambiguity to flag).
  const suggestedFound =
    !!suggestedBridgeDeviceId && onlineDevices.some((d) => d.id === suggestedBridgeDeviceId);
  const showBridgeHint = !suggestedFound && onlineDevices.length > 1;
  // A plain <select> gets unwieldy past a handful of agents; swap in a
  // searchable input+datalist combobox once there are enough candidates
  // that scanning the list stops being the fast path.
  // Also when the list leaves agents out: only typed text can reach those.
  const useBridgeCombobox = onlineDevices.length > 8 || moreAgents !== null;

  const labelFor = useCallback(
    (d: DeviceOption) =>
      d.id === suggestedBridgeDeviceId
        ? `${d.name} (${t('discovery:proxyConnect.discoveredThisAsset')})`
        : d.name,
    [suggestedBridgeDeviceId, t],
  );

  // Resolves free-typed combobox text to exactly one online device — an
  // exact (case-insensitive) match on its name, its displayed label, its
  // hostname OR its own id. Returns undefined on no match AND on an ambiguous multi-match,
  // since Connect must never bridge through a device the text doesn't
  // uniquely name.
  // `byHostname`: names are no proof while more agents match than are listed.
  const matchBridgeDevice = useCallback(
    (text: string, byHostname: boolean): DeviceOption | undefined => {
      const lower = text.trim().toLowerCase();
      if (!lower) return undefined;
      const matches = onlineDevices.filter(
        (d) => (byHostname ? [d.hostname ?? d.name, d.id] : [labelFor(d), d.name, d.hostname, d.id]).some((value) => value?.toLowerCase() === lower),
      );
      return matches.length === 1 ? matches[0] : undefined;
    },
    [onlineDevices, labelFor],
  );

  // What a person typed in the combobox, exactly as typed: the agent follows
  // from the text, and never the text from the agent. Null until they type.
  const [typedAgent, setTypedAgent] = useState<string | null>(null);
  const typedText = typedAgent?.trim() ?? '';

  // When the list leaves agents out, typed text is looked up on the server too;
  // what that finds joins the list. Until it answered, a listed agent may not
  // be the only one of its name.
  const [agentSearch, setAgentSearch] = useState<{ text: string; result: AgentSearchResult } | null>(null);
  const searchAgents = moreAgents?.search;
  useEffect(() => {
    setAgentSearch(null);
    if (!searchAgents || !typedText) return;
    let current = true;
    const timer = setTimeout(() => {
      void searchAgents(typedText).then((result) => { if (current) setAgentSearch({ text: typedText, result }); });
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [searchAgents, typedText]);
  const searchResult = agentSearch?.text === typedText ? agentSearch.result : null;
  const searching = Boolean(searchAgents && typedText && !searchResult);
  const deviceId = typedAgent === null
    ? chosen?.id ?? ''
    : searching ? '' : matchBridgeDevice(typedText, searchResult === 'more')?.id ?? '';
  // Closing the panel ends the typing, not the choice made by it.
  useEffect(() => {
    if (open || typedAgent === null) return;
    if (deviceId) setPickedId(deviceId);
    setTypedAgent(null);
  }, [open, typedAgent, deviceId]);
  const agentNotice = searching
    ? t('networkDeviceDetailPage.agents.searching')
    : searchResult === 'failed'
    ? t('networkDeviceDetailPage.agents.searchFailed')
    : typedText && !deviceId
    ? searchResult === 'more' ? t('networkDeviceDetailPage.agents.moreMatch') : t('networkDeviceDetailPage.agents.noMatch')
    : moreAgents && t('networkDeviceDetailPage.agents.more', { listed: moreAgents.listed, total: moreAgents.total });
  const bridgeText = typedAgent ?? (chosen ? labelFor(chosen) : '');

  // The scan says which scheme a confirmed page speaks. Any other scheme is a
  // guess from the port number, which the operator can change.
  const schemeEditable = !page?.confirmed;
  const knownScheme = page?.scheme ?? defaultSchemeForPort(port);
  const [pickedScheme, setPickedScheme] = useState<'http' | 'https' | null>(null);
  const scheme = schemeEditable ? pickedScheme ?? knownScheme : knownScheme;
  const [skipTlsVerify, setSkipTlsVerify] = useState(false);
  // The verdict is the one of the latest scan, also in an open panel: the
  // person must not accept a certificate on the word of an older one.
  const latest = page && pages?.find((p) => pageKey(p) === pageKey(page));
  const tls = latest ? latest.tls : page?.tls;
  // Both answers were given for one page, in one opening of the panel.
  useEffect(() => {
    setPickedScheme(null);
    setSkipTlsVerify(false);
  }, [open, assetId, port, knownScheme]);
  useEffect(() => {
    setSkipTlsVerify(false);
  }, [tls]);
  const [connecting, setConnecting] = useState(false);
  // A failed connect leaves the popover open, but Chrome has already dropped
  // focus to <body> (a disabled button can't hold it). Once Connect re-enables,
  // put focus back on it — unless the operator moved to another control in
  // the panel while the request was pending.
  const connectRef = useRef<HTMLButtonElement>(null);
  const refocusConnectRef = useRef(false);
  useEffect(() => {
    if (connecting || !refocusConnectRef.current) return;
    refocusConnectRef.current = false;
    const active = document.activeElement;
    const panel = panelRef.current;
    if (!panel || !active || !panel.contains(active) || active === connectRef.current) {
      connectRef.current?.focus();
    }
  }, [connecting]);
  const [retryingDevices, setRetryingDevices] = useState(false);
  const handleRetryDevices = useCallback(() => {
    // Move focus into the panel BEFORE disabling the button: a browser moves
    // focus to <body> when the currently-focused element becomes disabled,
    // which would escape the popover's focus containment entirely (jsdom
    // doesn't reproduce that specific move, so this only guards against it).
    panelRef.current?.focus();
    setRetryingDevices(true);
    void Promise.resolve(onRetryDevices()).finally(() => setRetryingDevices(false));
  }, [onRetryDevices]);
  const [inlineError, setInlineError] = useState<string>();

  const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;

  const request = JSON.stringify({
    deviceId,
    discoveredAssetId: assetId,
    port,
    scheme,
    skipTlsVerify: scheme === 'https' ? skipTlsVerify : false,
  });
  const userId = useAuthStore((state) => state.user?.id);
  const key = `${userId} ${request}`;
  const keyNow = useRef(key);
  keyNow.current = key;
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  // Drawn until `expire` takes it away with a word, also when its time is over by now.
  const link = unopened.get(key);
  const [expiredKey, setExpiredKey] = useState<string | null>(null);
  useEffect(() => { setExpiredKey(null); }, [open]);
  // What ran out while the panel was closed is no news when it opens.
  useLayoutEffect(() => {
    if (!open) return;
    for (const [kept, page] of unopened) {
      if (Date.now() >= page.until) unopened.delete(kept);
    }
    redraw();
  }, [open]);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const focusNext = useRef<'link' | 'connect' | null>(null);
  useEffect(() => {
    if (focusNext.current === 'link') linkRef.current?.focus();
    if (focusNext.current === 'connect') connectRef.current?.focus();
    focusNext.current = null;
  });

  const opened = () => {
    unopened.delete(key);
    setOpen(false);
    onAnnounce(t('networkDeviceDetailPage.live.webUiOpened'));
  };
  const expire = () => {
    unopened.delete(key);
    if (document.activeElement === linkRef.current) focusNext.current = 'connect';
    setExpiredKey(key);
    onAnnounce(t('networkDeviceDetailPage.webPages.linkExpired'));
  };
  const openByHand = (event: ReactMouseEvent, page: TunnelPage) => {
    if (Date.now() < page.until) {
      opened();
      return;
    }
    event.preventDefault();
    expire();
  };
  const expireRef = useRef(expire);
  expireRef.current = expire;
  const until = open ? link?.until : undefined;
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(() => expireRef.current(), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until, key]);

  /** Tries to open the page. A blocked tab is answered in the panel while it still shows this request, else in a toast. */
  const openPage = (page: TunnelPage) => {
    const tab = window.open(page.href, '_blank');
    if (tab && !tab.closed) {
      opened();
      return;
    }
    unopened.set(key, page);
    const message = t('networkDeviceDetailPage.webPages.tabBlocked');
    if (panelRef.current && keyNow.current === key) {
      focusNext.current = 'link';
      redraw();
      onAnnounce(message);
      return;
    }
    showToast({
      type: 'warning',
      message,
      action: {
        label: t('networkDeviceDetailPage.webPages.openByHand'),
        onClick: () => { if (window.open(page.href, '_blank')) unopened.delete(key); },
      },
      duration: 10_000,
    });
  };

  const makeTunnel = async (): Promise<TunnelPage> => {
    // Counted from before the request: the server's clock starts later, so the link never outlives the tunnel.
    const until = Date.now() + LINK_LIFE_MS;
    const data = await runAction<{ tunnel: { id: string } }>({
      request: () =>
        fetchFromAgentOwner('/tunnels/proxy-connect', {
          method: 'POST',
          body: request,
        }),
      errorFallback: t('networkDeviceDetailPage.toasts.proxyConnectFailed'),
      friendly: (code) => {
        if (code === 'PROXY_TARGET_DISABLED') return t('networkDeviceDetailPage.proxyErrors.disabled');
        if (code === 'MFA_REQUIRED') return t('networkDeviceDetailPage.proxyErrors.mfaRequired');
        return undefined;
      },
    });
    return { href: buildRemoteProxyPageUrl(data.tunnel.id, `${assetIp}:${port}`, assetId), until };
  };

  const handleConnect = async () => {
    if (!deviceId || !portValid) return;
    setExpiredKey(null);
    setInlineError(undefined);
    if (link && Date.now() < link.until) {
      openPage(link);
      return;
    }
    unopened.delete(key);
    setConnecting(true);
    const me = {};
    const tunnel = making.get(key) ?? { page: makeTunnel(), opener: me };
    tunnel.opener = me;
    making.set(key, tunnel);
    try {
      const page = await tunnel.page;
      if (tunnel.opener === me) openPage(page);
    } catch (err) {
      if (tunnel.opener !== me) return;
      refocusConnectRef.current = true;
      // runAction already toasted a generic/friendly message; surface an
      // inline message too for the two codes that need a clear, sticky
      // explanation right next to the control that caused them.
      if (err instanceof ActionError && err.code === 'PROXY_TARGET_DISABLED') {
        setInlineError(t('networkDeviceDetailPage.proxyErrors.disabled'));
      } else if (err instanceof ActionError && err.code === 'MFA_REQUIRED') {
        setInlineError(t('networkDeviceDetailPage.proxyErrors.mfaRequired'));
      } else if (!(err instanceof ActionError)) {
        // runAction only toasts ActionErrors; anything else (e.g. the tab
        // failing to open after the tunnel was created) would otherwise end
        // silently with a re-enabled Connect button.
        showToast({ type: 'error', message: t('networkDeviceDetailPage.toasts.proxyConnectFailed') });
      }
    } finally {
      if (tunnel.opener === me) making.delete(key);
      setConnecting(false);
    }
  };

  // Nothing to offer. An open panel stays until it is closed, whatever a refresh brings.
  if (!mayConnect || (!portTyped && !open && choices.current.length === 0)) return null;

  return (
    <div className="relative inline-block" ref={containerRef}>
      {portTyped ? (
        <button
          type="button"
          ref={triggerRef}
          id={otherPortTriggerId(assetId)}
          data-testid="network-detail-other-port"
          title={t('networkDeviceDetailPage.webPages.otherPortHint')}
          aria-expanded={open}
          aria-controls={popoverId}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex h-9 items-center rounded-md px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('networkDeviceDetailPage.webPages.otherPort')}
        </button>
      ) : variant === 'header' ? (
        <button
          type="button"
          ref={triggerRef}
          data-testid="network-detail-open-web-ui"
          aria-expanded={open}
          aria-controls={popoverId}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Globe aria-hidden="true" className="h-3.5 w-3.5" />
          {t('networkDeviceDetailPage.openWebUi')}
        </button>
      ) : (
        <button
          type="button"
          ref={triggerRef}
          data-testid={variant === 'row' ? `network-row-open-web-ui-${assetId}` : `network-detail-port-proxy-${choices.current[0]?.port}`}
          title={t('networkDeviceDetailPage.openWebUi')}
          aria-expanded={open}
          aria-controls={popoverId}
          onClick={() => setOpen((o) => !o)}
          className={WEB_UI_PILL_CLASS}
        >
          <ExternalLink aria-hidden="true" className="h-3 w-3" />
          {t('networkDeviceDetailPage.openWebUi')}
        </button>
      )}

      {open && (
        <div
          id={popoverId}
          ref={panelRef}
          tabIndex={-1}
          style={fixedStyle}
          className={`z-30 w-72 rounded-md border bg-popover p-3 text-left shadow-lg ${
            variant === 'pill' ? 'absolute left-0 top-full mt-1' : 'fixed overflow-y-auto overscroll-contain'
          }`}
          role="dialog"
          aria-modal="false"
          aria-labelledby={titleId}
          data-testid={variant === 'pill' ? `network-detail-proxy-popover-${choices.current[0]?.port}` : 'network-detail-proxy-popover'}
        >
          <div id={titleId} className="mb-2 text-sm font-semibold">
            {t('discovery:proxyConnect.title', { target: `${assetIp}:${portValid ? port : '…'}` })}
          </div>

          <div className="mb-2">
            {portTyped ? (
              <>
                <label htmlFor={portFieldId} className="text-xs font-medium text-muted-foreground">
                  {t('networkDeviceDetailPage.proxyPort')}
                </label>
                <input
                  id={portFieldId}
                  ref={primaryControlRef as React.Ref<HTMLInputElement>}
                  type="number"
                  min={1}
                  max={65535}
                  inputMode="numeric"
                  data-testid="proxy-popover-port"
                  value={portText}
                  // An empty field is not wrong yet; Connect waits for a port.
                  aria-invalid={portText !== '' && !portValid}
                  aria-describedby={portText === '' || portValid ? undefined : `${portFieldId}-error`}
                  onChange={(e) => setPortText(e.target.value)}
                  className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs font-mono [appearance:textfield] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
                {portText !== '' && !portValid && (
                  <p id={`${portFieldId}-error`} className="mt-1 text-xs text-destructive" data-testid="proxy-popover-port-error">
                    {t('networkDeviceDetailPage.proxyPortInvalid')}
                  </p>
                )}
              </>
            ) : hasPageChoice ? (
              <>
                <label htmlFor={portFieldId} className="text-xs font-medium text-muted-foreground">
                  {t('networkDeviceDetailPage.proxyPort')}
                </label>
                <select
                  id={portFieldId}
                  ref={primaryControlRef as React.Ref<HTMLSelectElement>}
                  data-testid="proxy-popover-page-select"
                  value={page ? pageKey(page) : ''}
                  onChange={(e) => setPicked(e.target.value)}
                  className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs font-mono focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {choices.current.map((p) => (
                    <option key={pageKey(p)} value={pageKey(p)}>{pageLabel(p.port, p === page ? scheme : p.scheme)}</option>
                  ))}
                </select>
              </>
            ) : page && (
              <p className="text-xs text-muted-foreground">
                {t('networkDeviceDetailPage.proxyPort')}{' '}
                <span className="font-mono text-foreground" data-testid="proxy-popover-page">{pageLabel(page.port, scheme)}</span>
              </p>
            )}
            {page && !page.confirmed && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid="proxy-popover-not-checked">
                {t('networkDeviceDetailPage.webPages.notConfirmed')}
              </p>
            )}
          </div>

          {devicesError ? (
            <div className="space-y-1.5">
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {t('networkDeviceDetailPage.proxyErrors.agentListFailed')}
              </p>
              <button
                type="button"
                data-testid="proxy-popover-retry-agents"
                onClick={handleRetryDevices}
                disabled={retryingDevices}
                className="text-xs text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {retryingDevices ? t('common:states.processing') : t('common:actions.retry')}
              </button>
            </div>
          ) : onlineDevices.length === 0 ? (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {t('networkDeviceDetailPage.proxyErrors.noOnlineAgent', { ip: assetIp })}
            </p>
          ) : (
            <div className="space-y-2">
              <div>
                <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
                  <label htmlFor={`proxy-bridge-${idSuffix}`}>{t('discovery:proxyConnect.throughAgent')}</label>
                  <HelpTooltip text={t('discovery:proxyConnect.throughAgentHelp')} />
                </div>
                {useBridgeCombobox ? (
                  <>
                    <input
                      id={`proxy-bridge-${idSuffix}`}
                      list={`proxy-bridge-devices-${idSuffix}`}
                      ref={portTyped || hasPageChoice ? undefined : (primaryControlRef as React.Ref<HTMLInputElement>)}
                      data-testid="proxy-popover-bridge-select"
                      value={bridgeText}
                      aria-invalid={!deviceId && !searching}
                      onChange={(e) => setTypedAgent(e.target.value)}
                      // The name that is there is to be replaced, not added to.
                      onFocus={(e) => e.currentTarget.select()}
                      onMouseDown={(e) => {
                        if (typedAgent !== null) return;
                        // Left alone, the browser puts the caret into the name after the click.
                        e.preventDefault();
                        e.currentTarget.focus();
                        e.currentTarget.select();
                      }}
                      className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    <datalist id={`proxy-bridge-devices-${idSuffix}`}>
                      {onlineDevices.map((d) => (
                        <option key={d.id} value={labelFor(d)} />
                      ))}
                    </datalist>
                  </>
                ) : (
                  <select
                    id={`proxy-bridge-${idSuffix}`}
                    ref={portTyped || hasPageChoice ? undefined : (primaryControlRef as React.Ref<HTMLSelectElement>)}
                    data-testid="proxy-popover-bridge-select"
                    value={deviceId}
                    onChange={(e) => setPickedId(e.target.value)}
                    className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {onlineDevices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {labelFor(d)}
                      </option>
                    ))}
                  </select>
                )}
                {agentNotice && (
                  <p
                    className={`mt-1 text-xs ${searchResult === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}
                    role="status"
                    data-testid="proxy-popover-more-agents"
                  >
                    {agentNotice}
                  </p>
                )}
                {showBridgeHint && (
                  <p className="mt-1 text-xs text-muted-foreground" data-testid="proxy-popover-bridge-hint">
                    {t('discovery:proxyConnect.pickAgentHint', { ip: assetIp })}
                  </p>
                )}
              </div>

              {schemeEditable && (
                <div>
                  <label
                    htmlFor={`proxy-scheme-${idSuffix}`}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t('discovery:proxyConnect.scheme')}
                  </label>
                  <select
                    id={`proxy-scheme-${idSuffix}`}
                    data-testid="proxy-popover-scheme-select"
                    value={scheme}
                    onChange={(e) => {
                      const next = e.target.value as 'http' | 'https';
                      setPickedScheme(next);
                      if (next !== 'https') setSkipTlsVerify(false);
                    }}
                    className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value="http">HTTP</option>
                    <option value="https">HTTPS</option>
                  </select>
                </div>
              )}

              {scheme === 'https' && (
                <div>
                  {tls === 'untrusted' && (
                    <p id={notVerifiedId} className="mb-1 text-xs text-warning-ink" data-testid="proxy-popover-not-verified">
                      {t('networkDeviceDetailPage.webPages.notVerified')}
                    </p>
                  )}
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={skipTlsVerify}
                      aria-describedby={tls === 'untrusted' ? notVerifiedId : undefined}
                      onChange={(e) => setSkipTlsVerify(e.target.checked)}
                      data-testid="proxy-popover-allow-self-signed"
                      className="focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    {t('discovery:proxyConnect.allowSelfSigned')}
                  </label>
                  <p className="ml-6 text-xs text-muted-foreground">
                    {t('discovery:proxyConnect.allowSelfSignedHint')}
                  </p>
                </div>
              )}

              {isOldSighting(lastSeenAt) && (
                <p
                  id={lastSeenId}
                  className="text-xs text-warning-ink"
                  title={formatTimestamp(lastSeenAt, timezone)}
                  data-testid="proxy-popover-last-seen"
                >
                  {t('deviceListV2.multiboot.lastSeen', { time: formatLastSeen(lastSeenAt, timezone) })}
                </p>
              )}
              <button
                type="button"
                ref={connectRef}
                aria-describedby={isOldSighting(lastSeenAt) ? lastSeenId : undefined}
                data-testid="proxy-popover-connect"
                onClick={() => void handleConnect()}
                disabled={connecting || !deviceId || !portValid}
                className="mt-1 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {connecting ? t('networkDeviceDetailPage.connecting') : t('discovery:proxyConnect.connect')}
              </button>
            </div>
          )}

          {(link || expiredKey === key) && (
            <div
              className="mt-2 rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5 text-xs text-warning-ink"
              data-testid="proxy-popover-blocked"
            >
              <p>{link ? t('networkDeviceDetailPage.webPages.tabBlocked') : t('networkDeviceDetailPage.webPages.linkExpired')}</p>
              {link && (
                <a
                  ref={linkRef}
                  href={link.href}
                  target="_blank"
                  rel="noopener"
                  data-testid="proxy-popover-open-by-hand"
                  onClick={(e) => openByHand(e, link)}
                  // The middle button; the right one opens the browser's menu.
                  onAuxClick={(e) => { if (e.button === 1) openByHand(e, link); }}
                  className="mt-1 inline-flex items-center gap-1 rounded-sm font-medium underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ExternalLink aria-hidden="true" className="h-3 w-3 shrink-0" />
                  {t('networkDeviceDetailPage.webPages.openByHand')}
                </a>
              )}
            </div>
          )}

          {inlineError && (
            <div
              role="alert"
              className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
            >
              {inlineError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
