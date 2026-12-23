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
  /** null: this device has no default tool. undefined: the screen does not know. */
  defaultProviderId: string | null | undefined;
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
  /** Room for choices about the session itself (#12343). Nothing yet. */
  sessionOptions: MenuItemModel[];
}

export function buildConnectMenu({ providers, defaultProviderId, browser, os, needsVnc, disabled, inFlight }: ConnectMenuInput): ConnectMenu {
  const others = providers.filter((tool) => tool.id !== defaultProviderId);
  const hasDefaultTool = others.length < providers.length;
  // The browser desktop is WebRTC only, so it cannot stand in for VNC. And it
  // is no way around a disabled button.
  const offersBrowser = browser.flag && !needsVnc && !disabled;
  const unsupported = browser.preflight === 'unsupported';

  let primary: ConnectMenu['primary'] = 'builtin';
  if (hasDefaultTool) primary = 'provider';
  else if (needsVnc) primary = 'vnc';
  // Only when it is sure that no default tool is passed over. Otherwise the
  // click asks the server first, and a tab can no longer open after that.
  else if (offersBrowser && !unsupported && os === 'linux' && defaultProviderId === null) primary = 'browser';

  const items: MenuItemModel[] = [];
  // Nothing in the menu could run on a disabled button, which carries the reason.
  if (!disabled && (providers.length > 0 || offersBrowser)) {
    items.push(...others.map((tool) => ({ kind: 'provider' as const, tool, disabled: inFlight })));
    items.push({ kind: 'builtin', disabled: inFlight, separatorBefore: others.length > 0 });
    if (offersBrowser) items.push({ kind: 'browser', disabled: inFlight || unsupported, unsupported });
  }
  return { primary, items, sessionOptions: [] };
}

/**
 * What the compact and the icon button show beside their main action: the one
 * of built-in viewer and browser that it does not open. They list no tools.
 */
export function compactItems({ primary, items }: ConnectMenu): Exclude<MenuItemModel, { kind: 'provider' }>[] {
  const other = primary === 'browser' ? 'builtin' : 'browser';
  return items.filter((item): item is Exclude<MenuItemModel, { kind: 'provider' }> => item.kind === other);
}
