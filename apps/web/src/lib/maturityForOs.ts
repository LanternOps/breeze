import type { FeatureKey } from '@breeze/shared';

/**
 * The remote desktop maturity key for a device OS, or null when the OS has no
 * Beta label (Windows, or an OS not yet known). One place so every desktop
 * surface agrees on which devices carry the label.
 */
export function maturityForOs(os: string | null | undefined): FeatureKey | null {
  switch (os) {
    case 'macos':
      return 'remote_desktop_macos';
    case 'linux':
      return 'remote_desktop_linux';
    default:
      return null;
  }
}
