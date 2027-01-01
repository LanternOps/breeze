import { describe, expect, it } from 'vitest';

import type { Alert } from '../../../services/api';
import type { MobileSummary } from '../../../services/systems';
import { deriveHeroState } from '../../systems/heroCopy';
import { countIssues, isIssue } from '../../systems/issueRule';
import { deriveStripFleetSegments, formatFleetStripCopy } from './homeFleetStripCopy';

function summary(
  devices: Partial<MobileSummary['devices']> = {},
  alerts: Partial<MobileSummary['alerts']> = {},
): MobileSummary {
  return {
    devices: { total: 0, online: 0, offline: 0, maintenance: 0, ...devices },
    alerts: { total: 0, active: 0, acknowledged: 0, resolved: 0, critical: 0, ...alerts },
  };
}

describe('formatFleetStripCopy', () => {
  it('formats plural counts', () => {
    expect(formatFleetStripCopy(summary({ online: 34, offline: 23 }), { critical: 0, warning: 2 })).toBe(
      '34 online · 23 offline · 2 issues',
    );
  });

  it('singularizes exactly one issue', () => {
    expect(formatFleetStripCopy(summary({ online: 1, offline: 0 }), { critical: 0, warning: 1 })).toBe(
      '1 online · 0 offline · 1 issue',
    );
  });

  it('collapses zero issues to "no issues"', () => {
    expect(formatFleetStripCopy(summary({ online: 10, offline: 0 }), { critical: 0, warning: 0 })).toBe(
      '10 online · 0 offline · no issues',
    );
  });

  it('does not pluralize online/offline counts (they have no unit word)', () => {
    expect(formatFleetStripCopy(summary({ online: 1, offline: 1 }), { critical: 0, warning: 0 })).toBe(
      '1 online · 1 offline · no issues',
    );
  });

  it('shows a zero online count plainly rather than collapsing it like issues', () => {
    expect(formatFleetStripCopy(summary({ online: 0, offline: 5 }), { critical: 0, warning: 0 })).toBe(
      '0 online · 5 offline · no issues',
    );
  });

  // #5364: the strip counted alerts only while the Systems hero counted
  // alerts + open fleet findings, so the same fleet read "no issues" on Home
  // and "3 issues across 3 organizations" one tab over.
  it('counts open fleet findings even when no alerts are active', () => {
    expect(formatFleetStripCopy(summary({ online: 36, offline: 15 }), { critical: 0, warning: 0 }, 3)).toBe(
      '36 online · 15 offline · 3 issues',
    );
  });

  it('adds findings to active alerts rather than replacing them', () => {
    expect(formatFleetStripCopy(summary({ online: 36, offline: 15 }), { critical: 0, warning: 2 }, 3)).toBe(
      '36 online · 15 offline · 5 issues',
    );
  });

  it('singularizes a lone finding', () => {
    expect(formatFleetStripCopy(summary({ online: 4, offline: 0 }), { critical: 0, warning: 0 }, 1)).toBe(
      '4 online · 0 offline · 1 issue',
    );
  });

  it('still says "no issues" with zero alerts and zero findings', () => {
    expect(formatFleetStripCopy(summary({ online: 36, offline: 15 }), { critical: 0, warning: 0 }, 0)).toBe(
      '36 online · 15 offline · no issues',
    );
  });

  // A failed findings fetch degrades to 0 rather than hiding the strip
  // (#5177), which is the same thing as omitting the argument entirely.
  it('treats an omitted findings count as zero', () => {
    expect(formatFleetStripCopy(summary({ online: 36, offline: 15 }), { critical: 0, warning: 2 })).toBe(
      '36 online · 15 offline · 2 issues',
    );
  });
});

describe('the strip and Systems count the same alerts', () => {
  const devices = { total: 10, online: 10 };
  // `/mobile/summary` counts every severity in `active`.
  const withActive = (active: number) => summary(devices, { active });

  it('three low alerts are no issue on either screen', () => {
    const low = Array.from({ length: 3 }, () => ({ severity: 'low', acknowledged: false }));
    expect(formatFleetStripCopy(withActive(3), countIssues(low))).toBe('10 online · 0 offline · no issues');
    expect(deriveHeroState(withActive(3), (low as Alert[]).filter(isIssue)).copy).toBe('10 devices, all healthy.');
  });

  it('counts critical, high and medium, without the acknowledged ones', () => {
    const alerts = [
      { severity: 'critical', acknowledged: false },
      { severity: 'high', acknowledged: false },
      { severity: 'medium', acknowledged: false },
      { severity: 'medium', acknowledged: true },
      { severity: 'info', acknowledged: false },
    ] as Alert[];
    expect(formatFleetStripCopy(withActive(4), countIssues(alerts))).toBe('10 online · 0 offline · 3 issues');
    expect(deriveHeroState(withActive(4), alerts.filter(isIssue)).copy).toBe('3 issues.');
  });

  it('says nothing about issues when the alerts could not be read', () => {
    expect(formatFleetStripCopy(withActive(3), null, 2)).toBe('10 online · 0 offline');
  });
});

describe('deriveStripFleetSegments', () => {
  it('paints offline devices amber, matching the Systems hero (#5364)', () => {
    expect(
      deriveStripFleetSegments(
        summary({ total: 51, online: 36, offline: 15 }),
        { critical: 0, warning: 0 },
      ),
    ).toEqual({ healthy: 36, warning: 15, critical: 0 });
  });

  it('folds active alerts into the warning slice', () => {
    expect(
      deriveStripFleetSegments(
        summary({ total: 10, online: 10, offline: 0, maintenance: 0 }),
        { critical: 0, warning: 2 },
      ),
    ).toEqual({ healthy: 8, warning: 2, critical: 0 });
  });
});
