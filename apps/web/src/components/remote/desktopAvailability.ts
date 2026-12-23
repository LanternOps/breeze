import type { DesktopAccessState, RemoteAccessPolicy } from '@breeze/shared';

// Reasons where VNC relay is a viable fallback (when the user has enabled VNC Relay policy).
// These are cases where WebRTC desktop can't work but the native macOS Screen Sharing
// path via kickstart can still connect (login window, legacy OS, helper stuck, etc).
const VNC_FALLBACK_REASONS = new Set([
  'unsupported_os',
  'helper_not_connected',
  'virtual_display_unavailable',
]);

export function canFallbackToVNC(
  desktopAccess: DesktopAccessState | null | undefined,
  remoteAccessPolicy?: RemoteAccessPolicy | null,
): boolean {
  if (!desktopAccess || desktopAccess.mode !== 'unavailable') return false;
  if (remoteAccessPolicy?.vncRelay !== true) return false;
  return VNC_FALLBACK_REASONS.has(desktopAccess.reason ?? '');
}

export function desktopAccessUnavailableReason(
  desktopAccess: DesktopAccessState | null | undefined,
  remoteAccessPolicy?: RemoteAccessPolicy | null,
  translate?: (key: string) => string,
): string | null {
  if (!desktopAccess || desktopAccess.mode !== 'unavailable') {
    return null;
  }

  // VNC fallback masks the unavailable reason — user can click through to VNC.
  if (canFallbackToVNC(desktopAccess, remoteAccessPolicy)) {
    return null;
  }

  switch (desktopAccess.reason) {
    case 'unsupported_os':
      return translate?.('connectDesktopButton.unavailable.unsupportedOs') ?? null;
    case 'missing_entitlement':
      return translate?.('connectDesktopButton.unavailable.missingEntitlement') ?? null;
    case 'manual_install':
      return translate?.('connectDesktopButton.unavailable.manualInstall') ?? null;
    case 'missing_permission':
      return translate?.('connectDesktopButton.unavailable.missingPermission') ?? null;
    case 'virtual_display_unavailable':
      return translate?.('connectDesktopButton.unavailable.virtualDisplay') ?? null;
    case 'helper_not_connected':
      return translate?.('connectDesktopButton.unavailable.helperNotConnected') ?? null;
    case 'no_display_session':
      return translate?.('connectDesktopButton.unavailable.noDisplaySession') ?? null;
    case 'wayland_unsupported':
      return translate?.('connectDesktopButton.unavailable.waylandUnsupported') ?? null;
    case 'x11_connect_failed':
      return translate?.('connectDesktopButton.unavailable.x11ConnectFailed') ?? null;
    case 'x11_auth_failed':
      return translate?.('connectDesktopButton.unavailable.x11AuthFailed') ?? null;
    default:
      return translate?.('connectDesktopButton.unavailable.default') ?? null;
  }
}
