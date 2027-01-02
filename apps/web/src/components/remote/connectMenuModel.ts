import type { OSType } from '@breeze/shared';
import type { RemoteToolOption } from './ConnectDesktopButton';

/**
 * What Connect Desktop offers and what its main click does. Pure, so that the
 * full-size, the compact and the icon button decide alike.
 */

export interface BrowserAvailability {
  /** The server's rollout flag, false while it is not known. */
  flag: boolean;
  /** Whether this browser can show the video. `pending` offers it: the page checks again. */
  preflight: 'pending' | 'ok' | 'unsupported';
}

export type MenuItemModel =
  | { kind: 'provider'; tool: RemoteToolOption; disabled: boolean }
  | { kind: 'builtin'; disabled: boolean; separatorBefore: boolean }
  /** `unsupported` is the reason to name; a connect in flight disables it as well. */
  | { kind: 'browser'; disabled: boolean; unsupported: boolean };

export interface ConnectMenuInput {
  providers: RemoteToolOption[];
  /** The tool the main click launches. null does not say why: see `noDefaultTool`. */
  defaultProviderId: string | null;
  /** It is sure that no default tool is set up for this device (`hasNoDefaultTool`). */
  noDefaultTool: boolean;
  browser: BrowserAvailability;
  os: OSType | null;
  /** The device can be reached only over VNC right now. */
  needsVnc: boolean;
  disabled: boolean;
  inFlight: boolean;
}

export interface ConnectMenu {
  primary: 'provider' | 'builtin' | 'browser' | 'vnc';
  items: MenuItemModel[];
  /**
   * What the compact and the icon button show beside their main action, which
   * list no tools. The built-in viewer stays when the media check fails, so
   * that nothing swaps places under the pointer that started the check.
   */
  compactItems: Exclude<MenuItemModel, { kind: 'provider' }>[];
  /** Room for choices about the session itself (#12343). Nothing yet. */
  sessionOptions: MenuItemModel[];
}

export function buildConnectMenu({ providers, defaultProviderId, noDefaultTool, browser, os, needsVnc, disabled, inFlight }: ConnectMenuInput): ConnectMenu {
  const others = providers.filter((tool) => tool.id !== defaultProviderId);
  const hasDefaultTool = others.length < providers.length;
  // The browser desktop is WebRTC only, so it cannot stand in for VNC. And it
  // is no way around a disabled button.
  const offersBrowser = browser.flag && !needsVnc && !disabled;
  const unsupported = browser.preflight === 'unsupported';
  // Only when it is sure that no default tool is passed over. Otherwise the
  // click asks the server first, and a tab can no longer open after that.
  const browserFirst = offersBrowser && os === 'linux' && !hasDefaultTool && noDefaultTool;

  let primary: ConnectMenu['primary'] = 'builtin';
  if (hasDefaultTool) primary = 'provider';
  else if (needsVnc) primary = 'vnc';
  else if (browserFirst && !unsupported) primary = 'browser';

  const items: MenuItemModel[] = [];
  // Nothing in the menu could run on a disabled button, which carries the reason.
  if (!disabled && (providers.length > 0 || offersBrowser)) {
    items.push(...others.map((tool) => ({ kind: 'provider' as const, tool, disabled: inFlight })));
    items.push({ kind: 'builtin', disabled: inFlight, separatorBefore: others.length > 0 });
    if (offersBrowser) items.push({ kind: 'browser', disabled: inFlight || unsupported, unsupported });
  }
  const compactItems = items.filter((item): item is ConnectMenu['compactItems'][number] =>
    (item.kind === 'builtin' && browserFirst) || (item.kind === 'browser' && primary !== 'browser'));
  return { primary, items, compactItems, sessionOptions: [] };
}

/**
 * Whether GET /devices/:id says that no default tool is set up. Its default is
 * also null when the tool is set up but cannot launch on this device, or could
 * not be looked up, and a click then says why.
 */
export function hasNoDefaultTool(device: { hasRemoteAccessLauncher?: unknown; remoteAccessLaunchSkipReason?: unknown }): boolean {
  return device.hasRemoteAccessLauncher === false && device.remoteAccessLaunchSkipReason === 'no_provider_configured';
}
