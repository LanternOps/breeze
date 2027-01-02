/**
 * Row badges the old Devices list drew and the shared list must keep, pinned on
 * the shared list's column cells. Ported from DeviceList.statusHealthBadges,
 * possibleDuplicate, controlPlaneBlock (render tests only, not the
 * toDeviceListRow transform), helperInstallIssue, agentVersionRelation
 * (withheld #6449 and stuck #4073 describes) and DeviceList.test (agent-silent
 * badge, reliability provisional + trend glyph). Agent rows only: network and
 * manual rows draw none of them.
 */
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { DeviceSummary } from '@breeze/shared';

import { i18n, loadLocale } from '../../../lib/i18n';
import { buildDeviceColumns, type DeviceColumnOptions } from './deviceColumns';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const t = i18n.getFixedT('en', 'devices');
const ID = '11111111-1111-4111-8111-111111111111';
const OLD_ID = '99999999-9999-4999-8999-999999999999';
const uid = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

function row(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    rowId: `agent:${ID}`,
    id: ID,
    class: 'agent',
    orgId: 'org-1',
    orgName: 'Acme',
    siteId: 'site-1',
    siteName: 'HQ',
    agentId: 'agent-1',
    hostname: 'box-1',
    displayName: null,
    status: 'online',
    os: 'linux',
    osVersion: '22.04',
    osBuild: null,
    architecture: null,
    deviceRole: 'workstation',
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: 10,
    ramPercent: 20,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...overrides,
  };
}


function cell(id: string, r: DeviceSummary, opts: Partial<DeviceColumnOptions> = {}) {
  const found = buildDeviceColumns({ t, timezone: 'UTC', ...opts }).find((c) => c.id === id);
  if (!found) throw new Error(`no column ${id}`);
  const node: ReactNode = found.cell(r);
  return render(<div data-testid="cell">{node}</div>);
}
const tid = (r: DeviceSummary, suffix: string) => screen.getByTestId(`device-${r.id}-${suffix}`);
const maybe = (r: DeviceSummary, suffix: string) => screen.queryByTestId(`device-${r.id}-${suffix}`);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const H = 60 * 60 * 1000;

afterEach(() => {
  document.body.innerHTML = '';
});

const stuck = () => ({
  updateAttemptTargetVersion: '0.120.0',
  updateAttemptStartedAt: ago(3 * H),
  updateAttemptLastAt: ago(5 * 60_000),
});

describe('Status cell agent-health badges (#7214)', () => {
  it('flags a stuck agent update', () => {
    const r = row({ id: uid(4), ...stuck() });
    cell('status', r);
    expect(tid(r, 'status-update-stuck')).toBeTruthy();
  });

  it('flags an update-withheld device', () => {
    const r = row({ id: uid(5), updateOfferWithheldReason: 'edition_gate' });
    cell('status', r);
    expect(tid(r, 'status-update-withheld')).toBeTruthy();
  });

  it.each([
    ['os_below_minimum', 'macOS version is below the minimum', 'edition'],
    ['os_version_unknown', 'macOS version could not be determined', 'edition'],
    ['edition_unconfirmed', 'served edition', 'macOS'],
  ])('withheld tooltip for %s uses the matching copy', (reason, included, excluded) => {
    const r = row({ id: uid(5), updateOfferWithheldReason: reason });
    cell('status', r);
    const title = tid(r, 'status-update-withheld').getAttribute('title') ?? '';
    expect(title).toContain(included);
    expect(title).not.toContain(excluded);
  });

  it('flags an Assist-not-installed device', () => {
    const r = row({ id: uid(6), helperInstallIssue: 'awaiting_server_offer' });
    cell('status', r);
    expect(tid(r, 'status-helper-install-issue')).toBeTruthy();
  });

  it('shows no health badges for a healthy device', () => {
    const r = row({ id: uid(7) });
    cell('status', r);
    for (const s of ['status-update-stuck', 'status-update-withheld', 'status-helper-install-issue', 'status-overflow']) {
      expect(maybe(r, s)).toBeNull();
    }
  });

  it('shows none of the agent-only badges on a network or manual row', () => {
    for (const cls of ['network', 'manual'] as const) {
      document.body.innerHTML = '';
      const r = row({
        id: uid(3),
        class: cls,
        ...stuck(),
        updateOfferWithheldReason: 'edition_gate',
        helperInstallIssue: 'awaiting_server_offer',
        possibleReplacementOfDeviceId: OLD_ID,
        controlPlaneBlockKind: 'web_filter',
        mainAgentSilentSince: ago(H),
        watchdogStatus: 'connected',
      });
      cell('status', r);
      for (const s of [
        'status-update-stuck',
        'status-update-withheld',
        'status-helper-install-issue',
        'status-control-plane-block',
        'possible-duplicate-badge',
        'agent-silent-badge',
        'status-overflow',
      ]) {
        expect(maybe(r, s)).toBeNull();
      }
    }
  });
});

describe('Status cell at most one secondary pill (#8407)', () => {
  it('shows only the most severe pill inline and folds the rest into +N', () => {
    const r = row({
      id: uid(8),
      ...stuck(),
      updateOfferWithheldReason: 'edition_gate',
      helperInstallIssue: 'awaiting_server_offer',
      possibleReplacementOfDeviceId: OLD_ID,
    });
    cell('status', r);
    const overflow = tid(r, 'status-overflow');
    expect(overflow.textContent).toContain('+3');
    expect(overflow.contains(tid(r, 'status-update-stuck'))).toBe(false);
    for (const s of ['possible-duplicate-badge', 'status-helper-install-issue', 'status-update-withheld']) {
      expect(overflow.contains(tid(r, s))).toBe(true);
    }
  });

  const conditions: Array<[string, string, Partial<DeviceSummary>]> = [
    ['stuck', 'status-update-stuck', stuck()],
    ['agent-silent', 'agent-silent-badge', { mainAgentSilentSince: ago(H), watchdogStatus: 'connected' }],
    ['duplicate', 'possible-duplicate-badge', { possibleReplacementOfDeviceId: OLD_ID }],
    ['helper', 'status-helper-install-issue', { helperInstallIssue: 'awaiting_server_offer' }],
    ['cpblock', 'status-control-plane-block', { controlPlaneBlockKind: 'web_filter' }],
    ['withheld', 'status-update-withheld', { updateOfferWithheldReason: 'edition_gate' }],
  ];

  it.each(conditions.slice(0, -1).map((c, i) => [c[0], conditions[i + 1]![0], c, conditions[i + 1]!] as const))(
    'severity order: %s beats %s',
    (_h, _l, higher, lower) => {
      const r = row({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ...higher[2], ...lower[2] });
      cell('status', r);
      const overflow = tid(r, 'status-overflow');
      expect(overflow.textContent?.startsWith('+1')).toBe(true);
      expect(overflow.contains(tid(r, higher[1]))).toBe(false);
      expect(overflow.contains(tid(r, lower[1]))).toBe(true);
    },
  );

  it('keeps the pending-reboot dot alongside the chip', () => {
    const r = row({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ...stuck(), updateOfferWithheldReason: 'edition_gate', pendingReboot: true });
    cell('status', r);
    expect(tid(r, 'pending-reboot-badge')).toBeTruthy();
    expect(tid(r, 'status-overflow')).toBeTruthy();
  });

  it('renders no +N chip for a single secondary condition', () => {
    const r = row({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ...stuck() });
    cell('status', r);
    expect(tid(r, 'status-update-stuck')).toBeTruthy();
    expect(maybe(r, 'status-overflow')).toBeNull();
  });
});

describe('Status cell agent-silent badge (#800)', () => {
  it('renders the amber badge when mainAgentSilentSince is set AND watchdog is reporting', () => {
    const r = row({ id: uid(2), mainAgentSilentSince: ago(17 * 60_000), watchdogStatus: 'connected' });
    cell('status', r);
    const badge = tid(r, 'agent-silent-badge');
    expect(badge.textContent).toMatch(/Agent silent/i);
    expect(badge.textContent).toMatch(/17m/);
  });

  it('does NOT render when the watchdog is also offline', () => {
    const r = row({ id: uid(3), status: 'offline', mainAgentSilentSince: ago(H), watchdogStatus: 'offline' });
    cell('status', r);
    expect(maybe(r, 'agent-silent-badge')).toBeNull();
  });

  it('does NOT render when mainAgentSilentSince is null', () => {
    const r = row({ id: uid(4), mainAgentSilentSince: null, watchdogStatus: 'connected' });
    cell('status', r);
    expect(maybe(r, 'agent-silent-badge')).toBeNull();
  });

  it('still renders when watchdog reports failover', () => {
    const r = row({ id: uid(5), mainAgentSilentSince: ago(2 * H), watchdogStatus: 'failover' });
    cell('status', r);
    expect(tid(r, 'agent-silent-badge').textContent).toMatch(/2h/);
  });

  it('keeps the badge on a single line so it renders as a pill, not a circle (#1013)', () => {
    const r = row({ id: uid(6), mainAgentSilentSince: ago(12 * 24 * H), watchdogStatus: 'connected' });
    cell('status', r);
    expect(tid(r, 'agent-silent-badge').className).toContain('whitespace-nowrap');
  });
});

describe('Status cell possible-duplicate badge (#2764)', () => {
  it('badges a row that may be replacing an earlier device', () => {
    const r = row({ id: uid(1), possibleReplacementOfDeviceId: OLD_ID });
    cell('status', r);
    expect(tid(r, 'possible-duplicate-badge')).toBeInTheDocument();
  });

  it('renders no badge for an ordinary row', () => {
    const r = row({ id: uid(2), possibleReplacementOfDeviceId: null });
    cell('status', r);
    expect(maybe(r, 'possible-duplicate-badge')).toBeNull();
  });

  it('keeps the badge on an offline row', () => {
    const r = row({ id: uid(3), status: 'offline', possibleReplacementOfDeviceId: OLD_ID });
    cell('status', r);
    expect(tid(r, 'possible-duplicate-badge')).toBeInTheDocument();
  });
});

describe('Status cell control-plane block badge (#8868)', () => {
  it.each(['web_filter', 'captive_portal', 'plaintext_unknown'])('labels %s "Network filter"', (kind) => {
    const r = row({ id: uid(1), controlPlaneBlockKind: kind });
    cell('status', r);
    expect(tid(r, 'status-control-plane-block').textContent).toBe('Network filter');
  });

  it('labels an untrusted certificate distinctly', () => {
    const r = row({ id: uid(2), controlPlaneBlockKind: 'untrusted_certificate' });
    cell('status', r);
    expect(tid(r, 'status-control-plane-block').textContent).toBe('Certificate not trusted');
  });

  it('an active pill is the warning form with no last-known marker', () => {
    const r = row({ id: uid(4), controlPlaneBlockKind: 'web_filter' });
    cell('status', r);
    const badge = tid(r, 'status-control-plane-block');
    expect(badge.getAttribute('data-last-known')).toBeNull();
    expect(badge.className).toContain('text-warning');
  });

  it('a device that stopped reporting gets the muted last-known pill with a tooltip', () => {
    const r = row({
      id: uid(5),
      status: 'offline',
      controlPlaneBlockKind: 'web_filter',
      controlPlaneBlockLastKnownAt: '2026-10-18T09:05:00.000Z',
    });
    cell('status', r);
    const badge = tid(r, 'status-control-plane-block');
    expect(badge.textContent).toBe('Network filter');
    expect(badge.getAttribute('data-last-known')).toBe('true');
    expect(badge.className).toContain('text-muted-foreground');
    expect(badge.className).not.toContain('text-warning');
    expect(badge.getAttribute('title')).toMatch(/^Last reported .+; the device has not reported since\.$/);
  });

  it('shows no badge when the kind is null', () => {
    const r = row({ id: uid(3), controlPlaneBlockKind: null });
    cell('status', r);
    expect(maybe(r, 'status-control-plane-block')).toBeNull();
  });
});

describe('Helper Version cell Assist install issue badge (#6925)', () => {
  it('flags a device waiting for a helper offer', () => {
    const r = row({ id: uid(1), helperInstallIssue: 'awaiting_server_offer' });
    cell('helperVersion', r);
    const badge = tid(r, 'helper-install-issue');
    expect(badge.textContent).toBe('Not installed');
    expect(badge.getAttribute('title')).toMatch(/no Breeze Assist version/i);
  });

  it('flags an abandoned install with its own tooltip', () => {
    const r = row({ id: uid(2), helperInstallIssue: 'install_abandoned' });
    cell('helperVersion', r);
    expect(tid(r, 'helper-install-issue').getAttribute('title')).toMatch(/failed repeatedly/i);
  });

  it.each([
    ['webview2_outdated', /WebView2 Runtime is too old/],
    ['crash_loop', /kept closing/],
    ['unmanaged_install', /not installed by Breeze/],
  ])('labels %s "Assist unavailable", not "Not installed"', (issue, tooltip) => {
    const r = row({ id: uid(4), helperVersion: '0.125.0', helperInstallIssue: issue });
    cell('helperVersion', r);
    const badge = tid(r, 'helper-install-issue');
    expect(badge.textContent).toBe('Assist unavailable');
    expect(badge.getAttribute('title')).toMatch(tooltip);
  });

  it('shows no badge for a healthy device', () => {
    const r = row({ id: uid(3), helperVersion: '0.116.0' });
    cell('helperVersion', r);
    expect(maybe(r, 'helper-install-issue')).toBeNull();
    expect(tid(r, 'helper-version').textContent).toContain('0.116.0');
  });

  it('shows no Assist badge on a network row', () => {
    const r = row({ id: uid(2), class: 'network', helperInstallIssue: 'awaiting_server_offer' });
    cell('helperVersion', r);
    expect(maybe(r, 'helper-install-issue')).toBeNull();
  });
});

describe('Agent Version cell update offers withheld badge (#6449)', () => {
  it('flags a withheld device, in the coloured-relation state', () => {
    const r = row({ id: uid(6), agentVersion: '0.106.0', updateOfferWithheldReason: 'edition_unconfirmed' });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: { 'org-1': '0.110.0' } });
    expect(tid(r, 'update-withheld')).toBeTruthy();
  });

  it('flags a withheld device, in the plain (unknown relation) state', () => {
    const r = row({ id: uid(7), agentVersion: '0.110.0', updateOfferWithheldReason: 'edition_unconfirmed' });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: {} });
    expect(tid(r, 'update-withheld')).toBeTruthy();
  });

  it('shows no badge for a healthy device', () => {
    const r = row({ id: uid(8), agentVersion: '0.110.0' });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: { 'org-1': '0.110.0' } });
    expect(maybe(r, 'update-withheld')).toBeNull();
  });

  it('shows no badge on a network row', () => {
    const r = row({ id: uid(9), class: 'network', updateOfferWithheldReason: 'edition_unconfirmed' });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: {} });
    expect(maybe(r, 'update-withheld')).toBeNull();
  });
});

describe('Agent Version cell stuck update badge (#4073)', () => {
  const stuckLong = () => ({
    updateAttemptTargetVersion: '0.110.0',
    updateAttemptStartedAt: ago(3 * H),
    updateAttemptLastAt: ago(60_000),
  });

  it('flags a device whose update has been retrying past the threshold', () => {
    const r = row({ id: uid(1), agentVersion: '0.106.0', ...stuckLong() });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: { 'org-1': '0.110.0' } });
    expect(tid(r, 'update-stuck')).toBeTruthy();
  });

  it('flags it in the plain (unknown relation) state too', () => {
    const r = row({ id: uid(2), agentVersion: '0.110.0', ...stuckLong() });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: {} });
    expect(tid(r, 'update-stuck')).toBeTruthy();
  });

  it('does not flag an update that only just started', () => {
    const r = row({
      id: uid(3),
      agentVersion: '0.106.0',
      updateAttemptTargetVersion: '0.110.0',
      updateAttemptStartedAt: ago(60_000),
      updateAttemptLastAt: new Date().toISOString(),
    });
    cell('agentVersion', r, { effectiveAgentVersionByOrgId: { 'org-1': '0.110.0' } });
    expect(maybe(r, 'update-stuck')).toBeNull();
  });
});

describe('Reliability cell provisional score and trend glyph (#5876, #1720)', () => {
  it('renders a provisional score muted with a provisional title, not the success band', () => {
    const r = row({ id: uid(7), reliabilityScore: 95, reliabilityProvisional: true });
    cell('reliability', r);
    const badge = tid(r, 'reliability').querySelector('span') as HTMLElement;
    expect(badge.getAttribute('title')).toBe('Reliability 95/100 · provisional (recent fix or reimage)');
    expect(badge.className).toContain('bg-muted');
    expect(badge.className).toContain('text-muted-foreground');
    expect(badge.className).not.toContain('success');
  });

  it('omits the trend glyph on a provisional score', () => {
    const r = row({ id: uid(7), reliabilityScore: 95, reliabilityProvisional: true, reliabilityTrend: 'stable' });
    cell('reliability', r);
    expect(tid(r, 'reliability').textContent).toBe('95');
    expect(screen.queryByLabelText('Stable')).toBeNull();
  });

  it('does not render a trend glyph for a scored device with no trend', () => {
    const r = row({ id: uid(6), reliabilityScore: 80 });
    cell('reliability', r);
    expect(tid(r, 'reliability').textContent).toBe('80');
    for (const l of ['Improving', 'Stable', 'Degrading']) expect(screen.queryByLabelText(l)).toBeNull();
  });

  it.each([
    ['improving', 'Improving', '↑'],
    ['stable', 'Stable', '→'],
    ['degrading', 'Degrading', '↓'],
  ] as const)('shows the %s trend glyph alongside the score', (trend, label, glyph) => {
    const r = row({ id: uid(5), reliabilityScore: 60, reliabilityTrend: trend });
    cell('reliability', r);
    const c = tid(r, 'reliability');
    expect(c.textContent).toContain('60');
    expect(c.textContent).toContain(glyph);
    expect(screen.getByLabelText(label)).toBeInTheDocument();
  });
});

describe('the titles in another language', () => {
  const german = i18n.getFixedT('de-DE', 'devices');
  const titleOf = (id: string, suffix: string, over: Partial<DeviceSummary>) => {
    document.body.innerHTML = '';
    const r = row({ id: uid(7), ...over });
    cell(id, r, { t: german });
    const at = tid(r, suffix);
    return (at.title ? at : at.querySelector('[title]'))?.getAttribute('title');
  };

  it('the silent main agent and the reliability score', async () => {
    await loadLocale('de-DE');
    expect(titleOf('status', 'agent-silent-badge', { mainAgentSilentSince: ago(2 * H), watchdogStatus: 'connected' }))
      .toBe('Der Hauptagent meldet sich seit 2h nicht. Der Watchdog meldet sich noch: Das Gerät läuft also, aber der Agent hängt.');
    expect(titleOf('reliability', 'reliability', { reliabilityScore: 80 })).toBe('Zuverlässigkeit 80/100');
    expect(titleOf('reliability', 'reliability', { reliabilityScore: 80, reliabilityTrend: 'stable' })).toBe('Zuverlässigkeit 80/100 · Stabil');
    expect(titleOf('reliability', 'reliability', { reliabilityScore: 80, reliabilityProvisional: true }))
      .toBe('Zuverlässigkeit 80/100 · vorläufig (kürzlich repariert oder neu aufgesetzt)');
  });
});
