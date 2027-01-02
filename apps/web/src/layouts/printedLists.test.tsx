import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { OrgCombobox } from '@/components/billing/shared/OrgCombobox';
import AlertsSummary from '@/components/alerts/AlertsSummary';
import TimezoneSelect from '@/components/shared/TimezoneSelect';
import TicketQueueList from '@/components/tickets/TicketQueueList';
import type { TicketSummary } from '@/components/tickets/ticketConfig';
import { goneOnPaper, printedStyle } from './printRules.testUtil';

/* styles/print.css against the real parts: what a person reads stays, what is only open for a choice goes. */

const COMPONENTS = join(import.meta.dirname, '../components');
const onPage = (part: ReactNode) => render(<div data-frame="window"><main data-frame="page">{part}</main></div>);

const ticket = {
  id: 'tk-1', internalNumber: 'T-1', subject: 'Printer is offline', status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Acme', deviceId: null, deviceHostname: null, assignedTo: null, assigneeName: null, categoryId: null,
  dueDate: null, slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T10:00:00Z', updatedAt: '2026-06-01T10:00:00Z',
} as TicketSummary;

describe('a listbox on paper', () => {
  it('the queue of tickets is printed, without its tick boxes', () => {
    onPage(<TicketQueueList tickets={[ticket]} selectedId={null} loading={false} onSelect={vi.fn()} onToggleSelect={vi.fn()} />);
    expect(goneOnPaper(screen.getByText('Printer is offline'))).toBe(false);
    expect(goneOnPaper(screen.getByTestId('ticket-select-tk-1'))).toBe(true);
  });

  it('a long queue runs on to the next sheet, and a row keeps its form and stays whole', () => {
    const page = readFileSync(join(COMPONENTS, 'tickets/TicketsPage.tsx'), 'utf8');
    expect(page).toContain('data-print="whole" data-testid="tickets-page"');
    onPage(
      <div data-print="whole"><div className="min-h-0 flex-1 overflow-y-auto" data-testid="box">
        <TicketQueueList tickets={[ticket]} selectedId={null} loading={false} onSelect={vi.fn()} />
      </div></div>,
    );
    expect(printedStyle(screen.getByTestId('box'), 'height')).toBe('auto !important');
    const row = screen.getByRole('option');
    expect(printedStyle(row, 'break-inside')).toBe('avoid');
    expect([...row.querySelectorAll('*')].filter((part) => printedStyle(part, 'display')).map((part) => part.className)).toEqual([]);
  });

  it('the open choice of a time zone is not, and the chosen one is', () => {
    onPage(<TimezoneSelect value="Europe/Berlin" onChange={vi.fn()} label="Timezone" testId="zone" />);
    fireEvent.click(screen.getByTestId('zone-trigger'));
    expect(goneOnPaper(screen.getByTestId('zone-list'))).toBe(true);
    expect(goneOnPaper(screen.getByTestId('zone-trigger'))).toBe(false);
  });

  it('the open choice of an organization is not', () => {
    onPage(<OrgCombobox options={[{ id: 'o1', name: 'Acme' }]} value="o1" onSelect={vi.fn()} label="Organization" testId="org" />);
    fireEvent.click(screen.getByTestId('org-trigger'));
    expect(goneOnPaper(screen.getByTestId('org-list'))).toBe(true);
    expect(goneOnPaper(screen.getByTestId('org-trigger'))).toBe(false);
  });

  it('every listbox is known here: a new one has to say whether it is printed', () => {
    const files = execFileSync('grep', ['-rl', '--include=*.tsx', '--exclude=*.test.tsx', 'role="listbox"', COMPONENTS], { encoding: 'utf8' })
      .trim().split('\n').map((file) => file.slice(COMPONENTS.length + 1)).sort();
    expect(files).toEqual([
      'billing/shared/OrgCombobox.tsx', // an open choice
      'catalog/CatalogItemPicker.tsx', // an open choice, at the end of the body
      'layout/CommandPalette.tsx', // in the top bar
      'shared/TimezoneSelect.tsx', // an open choice
      'tickets/TicketQueueList.tsx', // printed
    ]);
  });
});

describe('a button that says how something stands', () => {
  it('the alerts of offline devices are counted on paper', () => {
    onPage(<AlertsSummary alerts={[]} staleCount={64} onFilterStale={vi.fn()} />);
    expect(goneOnPaper(screen.getByTestId('alerts-summary-stale'))).toBe(false);
  });

  /** The opening tag of the button that holds these words of its source. */
  const tagAround = (file: string, words: string) => {
    const source = readFileSync(join(COMPONENTS, file), 'utf8');
    const at = source.indexOf(words);
    expect(at, `${file} has ${words}`).toBeGreaterThan(-1);
    const from = source.lastIndexOf('<button', at + words.length);
    return source.slice(from, at + words.length + 60);
  };

  it.each([
    ['webhooks/WebhookList.tsx', 'handleToggle(webhook, event)}'],
    ['configurationPolicies/featureTabs/InlineEntityPicker.tsx', 'aria-haspopup="listbox"'],
    ['scripts/ScriptForm.tsx', 'handleOsToggle(os)}'],
    ['settings/CatalogItemEditorDrawer.tsx', 'setItemType(catalogType)}'],
    ['settings/CatalogItemEditorDrawer.tsx', 'setBillingType(bt)}'],
    ['settings/CatalogBundleContents.tsx', 'catalog-bundle-toggle-'],
    ['software/titles/columns.tsx', 'onOpen(row, version)}'],
    ['software/titles/columns.tsx', 'software-title-devices-'],
    ['software/removal/TitleRemovalStatus.tsx', 'onClick={count.onOpen}'],
    ['software/removal/TitleRemovalStatus.tsx', 'software-title-removal-failures'],
    ['integrations/ConnectionHealthPanel.tsx', 'connection-health-recent-toggle'],
    ['integrations/AccountingConnectionPanel.tsx', 'handleSetPushMode(mode)}'],
    ['automations/AutomationsPage.tsx', 'automations-tab-${key}'],
    ['security/SecurityScansPage.tsx', 'security-scans-tab-scans'],
    ['security/SecurityScansPage.tsx', 'security-scans-tab-threats'],
    ['security/SecurityScansPage.tsx', 'security-scans-tab-sweeps'],
    ['security/TrendsPage.tsx', 'toggleLine(key)}'],
    ['ai-risk/AiRiskDashboard.tsx', 'setTimeRange(r.value)}'],
    ['auditBaselines/BaselineList.tsx', 'askOrToggle(bl)}'],
    ['backup/BackupVerificationOverview.tsx', 'backupVerificationOverview.showList'],
    ['backup/SnapshotBrowser.tsx', 'aria-current={dirPath === selectedFolder'],
    ['backup/SnapshotBrowser.tsx', 'setSelectedFolder(folder.path)'],
    ['backup/BackupProfilePolicies.tsx', 'setAll(true)}'],
    ['backup/SeedSeriesRow.tsx', 'seed-outstanding'],
    ['billing/InvoiceLineDevices.tsx', 'invoice-line-devices-toggle-'],
    ['admin/PreviewFeaturesAdmin.tsx', 'selectPartner(partner)}'],
    ['patches/PatchDevicesPopover.tsx', '-devices`}'],
    ['configurationPolicies/AssignmentRoleOsFilters.tsx', 'toggleValue(roleFilter, role)'],
    ['configurationPolicies/AssignmentRoleOsFilters.tsx', 'toggleValue(osFilter, os.value)'],
    ['settings/portalAccess/PortalAccessPolicyForm.tsx', '-requests`}'],
    ['sensitiveData/PoliciesTab.tsx', 'toggleClass(cls.value)}'],
    ['sensitiveData/CreateScanModal.tsx', 'toggleClass(cls.value)}'],
    ['topology/ImpactPanel.tsx', 'onSelectNode(entry.id)}'],
    ['topology/TopologySiteRoster.tsx', "onSelect({ kind: 'node', id: nodeId })}>{entry.label}"],
    ['topology/TopologySiteRoster.tsx', "onSelect({ kind: 'node', id: nodeId })}>{nodesById"],
    ['topology/TopologySiteRoster.tsx', 'aria-controls={bodyId}'],
    ['topology/TopologySiteNotes.tsx', 'topology-site-notes'],
    ['topology/TopologyExplorer.tsx', 'topology-frontier'],
    ['topology/TopologyInspectorSections.tsx', 'onSelectNode?.(node.id)}'],
    ['remote/FileManager.tsx', 'navigateTo(segment.path)}'],
    ['remote/RegistryEditor.tsx', 'handleBreadcrumbClick(index)}'],
  ])('%s: %s', (file, words) => {
    expect(tagAround(file, words)).toContain('data-print=');
  });
});
