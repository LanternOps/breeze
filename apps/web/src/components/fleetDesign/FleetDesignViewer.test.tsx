import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetDesignOutcome } from '@breeze/shared';

const auth = vi.hoisted(() => ({ permissions: undefined as Array<{ resource: string; action: string }> | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { permissions: auth.permissions } }),
}));

import { fetchWithAuth } from '../../stores/auth';
import FleetDesignViewer from './FleetDesignViewer';
import { useDesignSelection } from './useDesignSelection';

/** Fleet Designer W04 (#5654) — renders the viewer with a real selection
 *  hook underneath (rather than a hand-rolled stub) so toggling a checkbox
 *  exercises the actual auto-select rules, not a mock of them. */
function Harness({ outcome, unavailable, deviceNames }: { outcome: FleetDesignOutcome; unavailable?: string[]; deviceNames?: Record<string, string> }) {
  const selection = useDesignSelection(new Set());
  return <FleetDesignViewer orgId="org-1" outcome={outcome} selection={selection} unavailable={unavailable} deviceNames={deviceNames} />;
}

const OUTCOME: FleetDesignOutcome = {
  schemaVersion: 1,
  sections: {
    found: {
      summary: ['12 devices found'],
      findings: [{ title: 'Old OS', deviceCount: 3, evidence: ['evidence'] }],
    },
    functions: [
      {
        functionKey: 'shared_workstation',
        deviceIds: ['d1', 'd2'],
        confidence: 0.9,
        evidence: ['e1'],
        itemRef: 'functions:shared_workstation',
      },
    ],
    monitoring: [
      {
        functionKey: 'shared_workstation',
        watches: [
          {
            watchType: 'service',
            name: 'svc',
            alertOnStop: true,
            autoRestart: false,
            rationale: 'r',
            itemRef: 'monitoring:shared_workstation:watch:0',
          },
        ],
        alertRules: [],
      },
    ],
    retired: [
      { kind: 'watch', policyId: 'p1', policyName: 'Old policy', itemName: 'Old watch', reason: 'unused', itemRef: 'retired:0' },
    ],
    automation: [
      {
        functionKey: 'shared_workstation',
        playbooks: [{ builtInName: 'Reboot on high CPU' }],
        scripts: [
          {
            name: 'Clear temp files',
            purpose: 'Free disk space',
            osTypes: ['windows'],
            language: 'powershell',
            content: 'Remove-Item -Recurse C:\\Temp\\*',
            itemRef: 'automation:shared_workstation:script:0',
          },
        ],
      },
    ],
    legacy: [
      { scriptId: 'legacy-1', scriptName: 'old-cleanup.ps1', intent: 'Cleanup disk', bucket: 'obsolete', notes: 'superseded', itemRef: 'legacy:legacy-1' },
      {
        scriptId: 'legacy-2',
        scriptName: 'backup.sh',
        intent: 'Backup files',
        bucket: 'covered',
        coveredBy: 'New backup policy',
        notes: '',
        itemRef: 'legacy:legacy-2',
      },
    ],
    baseline: { notes: ['baseline note'], numbers: { alertsPer100EndpointsPerMonth: 1, ticketsPerMonth: 2, precursors: [] } },
    unsure: {
      lowConfidenceFunctions: [],
      unreachableDevices: [],
      needsHuman: ['Confirm role for device X'],
      roleCorrections: [
        { deviceId: 'device-1', currentRole: 'server', proposedRole: 'shared_workstation', evidence: [], billingRelevant: true, itemRef: 'roleCorrections:device-1' },
      ],
    },
  },
  thresholds: {
    confidence: 0.6,
    precursors: { diskUsedPercent: 80, rebootPendingDays: 7, patchAgeDays: 30, certificateDays: 30, serviceRestartsPer30d: 2 },
  },
  generatedAt: new Date().toISOString(),
  markdown: '',
};

describe('FleetDesignViewer', () => {
  it('renders all eight sections', () => {
    render(<Harness outcome={OUTCOME} />);
    for (const key of ['found', 'functions', 'monitoring', 'retired', 'automation', 'legacy', 'baseline', 'unsure']) {
      expect(screen.getByTestId(`fleet-design-section-${key}`)).toBeTruthy();
    }
  });

  it('shows historical retired items without offering selection', () => {
    render(<Harness outcome={OUTCOME} />);
    const section = screen.getByTestId('fleet-design-section-retired');
    expect(section.textContent).toContain('Old watch');
    expect(section.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('renders an automation script as a selectable row and toggles selection', () => {
    render(<Harness outcome={OUTCOME} />);
    const checkbox = screen.getByTestId('fleet-design-item-automation:shared_workstation:script:0-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
  });

  it('does not auto-select the owning function when an automation script is selected', () => {
    render(<Harness outcome={OUTCOME} />);
    const scriptCheckbox = screen.getByTestId('fleet-design-item-automation:shared_workstation:script:0-checkbox') as HTMLInputElement;
    fireEvent.click(scriptCheckbox);

    const fnCheckbox = screen.getByTestId('fleet-design-item-functions:shared_workstation-checkbox') as HTMLInputElement;
    expect(fnCheckbox.checked).toBe(false);
  });

  it('renders the script content in a details element below the row', () => {
    render(<Harness outcome={OUTCOME} />);
    const details = screen.getByTestId('fleet-design-script-content-automation:shared_workstation:script:0');
    expect(details.tagName.toLowerCase()).toBe('details');
    expect(details.textContent).toContain('Remove-Item');
  });

  it('renders playbooks read-only (built-in name, no checkbox)', () => {
    render(<Harness outcome={OUTCOME} />);
    const automationSection = screen.getByTestId('fleet-design-section-automation');
    expect(automationSection.textContent).toContain('Reboot on high CPU');
  });

  it('renders the legacy table with bucket text, covered-by, an em dash for empty covered-by, and no checkboxes', () => {
    render(<Harness outcome={OUTCOME} />);
    const table = screen.getByTestId('fleet-design-legacy-table');
    expect(table.querySelector('input[type="checkbox"]')).toBeNull();

    const obsoleteRow = screen.getByTestId('fleet-design-legacy-row-legacy-1');
    expect(obsoleteRow.textContent).toContain('old-cleanup.ps1');
    expect(obsoleteRow.textContent).toContain('—');

    const coveredRow = screen.getByTestId('fleet-design-legacy-row-legacy-2');
    expect(coveredRow.textContent).toContain('New backup policy');
  });
});

describe('unavailable evidence', () => {
  it.each([
    ['org', 'Organization'], ['devices', 'Devices'], ['software', 'Software inventory'],
    ['services', 'System services'], ['network', 'Network evidence'], ['posture', 'Security posture'],
    ['health', 'Fleet health'], ['configuration', 'Configuration'], ['automation', 'Automation evidence'],
    ['logs', 'Event logs'], ['counts', 'Activity counts'], ['precursors', 'Early warning indicators'],
    ['approvedDesign', 'Drift since the approved design'], ['drift', 'Drift since the approved design'],
  ])('shows an explicit not-measured panel for %s', (key, title) => {
    render(<Harness outcome={OUTCOME} unavailable={[key]} />);
    const panel = screen.getByTestId(`fleet-design-section-${key}-not-measured`);
    expect(panel).toHaveTextContent(title);
    expect(panel).toHaveTextContent('Not measured');
    expect(screen.getByTestId('fleet-design-section-found')).toHaveTextContent('12 devices found');
  });

  it('does not mark evidence as unmeasured in older summaries', () => {
    render(<Harness outcome={OUTCOME} />);
    expect(screen.queryByTestId('fleet-design-section-drift-not-measured')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fleet-design-section-approvedDesign-not-measured')).not.toBeInTheDocument();
  });
});

describe('monitor-shaped rule proposals (W05c2 Task 15)', () => {
  it('keeps the approval identity of a monitor-shaped rule proposal', () => {
    const outcome = structuredClone(OUTCOME);
    outcome.sections.monitoring[0]!.alertRules = [{
      name: 'CPU monitor', kind: 'cpu', condition: { operator: 'gt', value: 80 },
      severity: 'high', cooldownMinutes: 5, responses: [], deliveryMode: 'inherit', deliveryChannelIds: [],
      rationale: 'Protect interactive sessions', action: 'none', paging: 'none',
      itemRef: 'monitoring:shared_workstation:rule:0',
    }];
    render(<Harness outcome={outcome} />);
    expect(screen.getByText('CPU monitor')).toBeInTheDocument();
    expect(screen.getByText('Protect interactive sessions')).toBeInTheDocument();
  });

  it('lists what the designer could not reach and was not sure of', () => {
    const outcome: FleetDesignOutcome = {
      ...OUTCOME,
      sections: {
        ...OUTCOME.sections,
        unsure: {
          needsHuman: [],
          unreachableDevices: ['dev-1', 'dev-2'],
          lowConfidenceFunctions: [{ functionKey: 'custom:kiosk', label: 'Kiosk', deviceIds: ['d1', 'd2'], confidence: 0.4, evidence: ['One user'] }],
          roleCorrections: [{ deviceId: 'd9', currentRole: 'server', proposedRole: 'kiosk', evidence: [], billingRelevant: true }],
        },
      },
    };
    render(<Harness outcome={outcome} />);
    const section = screen.getByTestId('fleet-design-section-unsure');
    expect(section).toHaveTextContent('2 devices could not be reached');
    expect(section.querySelector('a[href="/devices/dev-2"]')).not.toBeNull();
    expect(section).toHaveTextContent('Kiosk');
    expect(section).toHaveTextContent('40% confidence');
    expect(section).toHaveTextContent('One user');
    expect(section).toHaveTextContent('Server → kiosk');
    expect(section).not.toHaveTextContent('Nothing here.');
  });

  it('names and links the device of a corrected role and of an unreachable device', () => {
    const outcome = structuredClone(OUTCOME);
    outcome.sections.unsure.roleCorrections = [
      { deviceId: 'd3', currentRole: 'workstation', proposedRole: 'server', evidence: [], billingRelevant: true, itemRef: 'roleCorrections:d3' },
    ];
    outcome.sections.unsure.unreachableDevices = ['d4', 'd5'];
    render(<Harness outcome={outcome} deviceNames={{ d3: 'FILE-01', d4: 'KIOSK-02' }} />);
    expect(screen.getByRole('link', { name: 'FILE-01' })).toHaveAttribute('href', '/devices/d3');
    expect(screen.getByText('KIOSK-02').closest('a')).toHaveAttribute('href', '/devices/d4');
    // Not sent (gone, or not for this reader): a word, never the id.
    expect(screen.getByRole('link', { name: 'A device', hidden: true })).toHaveAttribute('href', '/devices/d5');
    expect(screen.queryByText('d5')).toBeNull();
  });
});

describe('FleetDesignViewer devices of a role', () => {
  const f = vi.mocked(fetchWithAuth);
  const page = (data: unknown[], nextCursor: string | null = null) =>
    ({ ok: true, status: 200, json: async () => ({ data, pagination: { nextCursor, limit: 200, total: 3 } }) }) as unknown as Response;
  const device = (id: string, hostname: string, displayName: string | null = null) => ({ id, hostname, displayName });
  const withKiosk = () => {
    const outcome = structuredClone(OUTCOME);
    outcome.sections.unsure.lowConfidenceFunctions = [{ functionKey: 'custom:kiosk', label: 'Kiosk', deviceIds: ['d3'], confidence: 0.4, evidence: [] }];
    return outcome;
  };
  const open = (key: string) => {
    const details = screen.getByTestId(`fleet-design-role-devices-${key}`) as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    return details;
  };
  beforeEach(() => { f.mockReset(); auth.permissions = undefined; });

  it('opens the devices behind the number, by name, each with a link', async () => {
    f.mockResolvedValueOnce(page([device('d2', 'WS-02'), device('other', 'WS-99')], 'CUR'));
    f.mockResolvedValueOnce(page([device('d1', 'WS-01', 'Reception')]));
    render(<Harness outcome={OUTCOME} />);
    expect(f).not.toHaveBeenCalled();
    const details = open('shared_workstation');
    expect(details.querySelector('summary')).toHaveTextContent('Show the 2 devices');
    await waitFor(() => expect(within(details).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Reception', '/devices/d1'],
      ['WS-02', '/devices/d2'],
    ]));
    // The design's organization, whatever the header has selected.
    expect(f.mock.calls.every(([url]) => new URL(String(url), 'http://x').searchParams.get('orgId') === 'org-1')).toBe(true);
    // To open the list is not to choose the role.
    expect(screen.getByTestId('fleet-design-item-functions:shared_workstation-checkbox')).not.toBeChecked();
  });

  it('reads the names once for all roles, and lists a device it cannot name too', async () => {
    f.mockResolvedValue(page([device('d1', 'WS-01')]));
    render(<Harness outcome={withKiosk()} />);
    const first = open('shared_workstation');
    await waitFor(() => expect(within(first).getAllByRole('link').map((a) => a.textContent)).toEqual(['WS-01', 'A device']));
    const kiosk = open('custom:kiosk');
    expect(kiosk.querySelector('summary')).toHaveTextContent('Show the device');
    expect(within(kiosk).getByRole('link', { name: 'A device' })).toHaveAttribute('href', '/devices/d3');
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('says it when the names cannot be read, and tries again', async () => {
    f.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    render(<Harness outcome={OUTCOME} />);
    const details = open('shared_workstation');
    expect(await within(details).findByRole('alert')).toHaveTextContent('Could not load the devices.');
    expect(within(details).queryAllByRole('link')).toEqual([]);
    f.mockResolvedValueOnce(page([device('d1', 'WS-01'), device('d2', 'WS-02')]));
    fireEvent.click(within(details).getByRole('button'));
    expect(await within(details).findByRole('link', { name: 'WS-01' })).toBeInTheDocument();
  });

  it('is not offered to a person who may not read devices', () => {
    auth.permissions = [{ resource: 'ai_agents', action: 'read' }];
    render(<Harness outcome={withKiosk()} />);
    expect(screen.getByTestId('fleet-design-item-functions:shared_workstation')).toHaveTextContent('2 devices');
    expect(screen.queryByTestId('fleet-design-role-devices-shared_workstation')).toBeNull();
    expect(screen.queryByTestId('fleet-design-role-devices-custom:kiosk')).toBeNull();
  });
});
