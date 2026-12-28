import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const raw = readFileSync(join(__dirname, '../../app.json'), 'utf8');
const expo = JSON.parse(raw).expo;

describe('app.json location config (foreground only)', () => {
  it('declares the when-in-use usage description and never says "tracking"', () => {
    const copy = expo.ios.infoPlist.NSLocationWhenInUseUsageDescription as string;
    expect(copy).toMatch(/not sent to Breeze unless you choose/);
    expect(copy.toLowerCase()).not.toContain('track');
  });

  it('declares android coarse + fine location permissions', () => {
    expect(expo.android.permissions).toEqual(
      expect.arrayContaining(['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION'])
    );
  });

  it('configures the expo-location plugin with background modes off', () => {
    const entry = expo.plugins.find((p: unknown) => Array.isArray(p) && p[0] === 'expo-location');
    expect(entry).toBeDefined();
    expect(entry[1].isIosBackgroundLocationEnabled).toBe(false);
    expect(entry[1].isAndroidBackgroundLocationEnabled).toBe(false);
    expect(entry[1].locationWhenInUsePermission).toBe(
      expo.ios.infoPlist.NSLocationWhenInUseUsageDescription
    );
  });

  it('does not leak W3 background location', () => {
    expect(raw).not.toMatch(/NSLocationAlways/);
    expect(raw).not.toMatch(/ACCESS_BACKGROUND_LOCATION/);
    const modes: string[] = expo.ios.infoPlist.UIBackgroundModes ?? [];
    expect(modes).not.toContain('location');
  });
});

// iOS 27 refuses to launch an app linked against the iOS 27 SDK unless it
// adopts the UIScene life cycle (build 1.0.1 (84) was rejected for exactly
// this: EXC_BREAKPOINT in UIApplicationEvaluateRuntimeIssueForNoSceneLifecycle-
// Adoption on every review device, while iOS 26 TestFlight devices were fine).
// Expo wires the scene delegate in from expo-build-properties; this guards the
// flag against being dropped in a plugin reshuffle. See STORE_SUBMISSION.md.
describe('app.json iOS scene lifecycle (iOS 27 launch requirement)', () => {
  const entry = expo.plugins.find(
    (p: unknown) => Array.isArray(p) && p[0] === 'expo-build-properties'
  );

  it('enables scene support through expo-build-properties', () => {
    expect(entry).toBeDefined();
    expect(entry[1].ios.enableSceneSupport).toBe(true);
  });

  it('registers expo-build-properties LAST so its AppDelegate edit runs FIRST', () => {
    // Expo config-plugin mods run in reverse registration order ("plugins
    // order matter: the later one would run first" — expo-build-properties
    // source). The scene plugin refuses a non-template AppDelegate.swift, so
    // it has to see the file before any other plugin touches it, which means
    // it must be the LAST entry here.
    expect(expo.plugins[expo.plugins.length - 1]).toBe(entry);
  });
});

// Wisp W06: nudges carry `breeze://wisp/thread/:id` deep links. The scheme is
// registered so the OS owns it; taps route from the push `data` this wave (no
// Linking listener yet).
describe('app.json URL scheme (Wisp W06)', () => {
  it('registers the breeze:// scheme', () => {
    expect(expo.scheme).toBe('breeze');
  });
});

// Play review flags permissions an app cannot justify. SYSTEM_ALERT_WINDOW
// ("display over other apps") comes from the React Native template for the dev
// overlay and READ_EXTERNAL_STORAGE from expo-image-picker's library manifest;
// the app needs neither (the photo library opens the system Photo Picker).
// WRITE_EXTERNAL_STORAGE is deliberately NOT blocked: expo-image-picker's
// camera path requires it below API 29, and minSdk is 24.
describe('app.json Android blocked permissions', () => {
  it('blocks SYSTEM_ALERT_WINDOW and READ_EXTERNAL_STORAGE', () => {
    expect(expo.android.blockedPermissions).toEqual(
      expect.arrayContaining([
        'android.permission.SYSTEM_ALERT_WINDOW',
        'android.permission.READ_EXTERNAL_STORAGE',
      ])
    );
  });

  it('keeps WRITE_EXTERNAL_STORAGE, which camera capture needs on API 24-28', () => {
    expect(expo.android.blockedPermissions ?? []).not.toContain(
      'android.permission.WRITE_EXTERNAL_STORAGE'
    );
  });
});

// Release skill Step 0.45 bumps the store version in app.json and
// package.json in one commit. A partial bump uploads a build whose two
// manifests disagree.
describe('store version (release Step 0.45)', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8'));

  it('is the same in app.json and package.json', () => {
    expect(expo.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.version).toBe(expo.version);
  });

  it('meets the minimum version for requester reply pushes', () => {
    const source = readFileSync(
      join(__dirname, '../../../../packages/shared/src/utils/mobilePushReasons.ts'),
      'utf8'
    );
    const match = source.match(/REQUESTER_REPLY_PUSH_MIN_APP_VERSION = '(\d+\.\d+\.\d+)'/);
    if (!match) throw new Error('Missing requester reply push minimum version');
    const minimum = match[1].split('.').map(Number);
    const current = expo.version.split('.').map(Number) as number[];
    const index = current.findIndex((part, i) => part !== minimum[i]);
    if (index !== -1) expect(current[index]).toBeGreaterThan(minimum[index]);
  });
});
