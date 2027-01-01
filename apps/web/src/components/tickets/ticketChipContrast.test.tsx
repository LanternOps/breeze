import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import SlaChip from './SlaChip';
import { SlaTimers } from './SlaTimers';
import TicketQueueList from './TicketQueueList';
import TicketComposer from './TicketComposer';
import TicketFeed from './TicketFeed';
import { TicketTriageControls, ticketHeader } from './TicketFocusHeader';
import { priorityConfig, statusConfig, type TicketComment, type TicketDetail, type TicketSummary } from './ticketConfig';
import { TICKET_TYPE_CHIP_CLASS } from './ticketType';
import { expectReadable, palette, PANE_BASES, QUEUE_BASES, worstContrast } from '../../testUtils/themeContrast';

/*
 * Ticket workspace text contrast. Every chip and label here is text-xs, so the
 * bar is WCAG AA 4.5:1. The queue rows add their own selected (primary/5) and
 * hover (muted/50) washes.
 */

const baseTicket: TicketSummary = {
  id: 'tk-1',
  internalNumber: 'T-1',
  subject: 'Printer',
  status: 'open',
  priority: 'normal',
  source: 'portal',
  orgId: 'org-1',
  orgName: 'Acme',
  deviceId: null,
  deviceHostname: null,
  assignedTo: null,
  assigneeName: null,
  categoryId: null,
  dueDate: null,
  slaBreachedAt: null,
  firstResponseAt: null,
  createdAt: '2026-06-01T10:00:00.000Z',
  updatedAt: '2026-06-01T10:00:00.000Z',
};
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

describe('ticket queue chips clear 4.5:1 in both themes', () => {
  it.each(Object.entries(statusConfig))('status chip: %s', (status, { color }) => {
    expectReadable(`status ${status}`, color, [], QUEUE_BASES);
  });

  it.each(Object.entries(priorityConfig))('priority chip: %s', (priority, { color }) => {
    expectReadable(`priority ${priority}`, color, [], QUEUE_BASES);
  });

  it.each(Object.entries(TICKET_TYPE_CHIP_CLASS))('type chip: %s', (type, classes) => {
    expectReadable(`type ${type}`, classes, [], QUEUE_BASES);
  });

  it.each([
    ['paused', { slaPausedAt: inMinutes(-10), resolutionDueAt: inMinutes(60) }],
    ['at-risk', { resolutionDueAt: inMinutes(20), resolutionWarnAt: inMinutes(-5) }],
    ['breached', { slaBreachedAt: inMinutes(-30) }],
  ] as const)('SLA chip: %s', (state, overrides) => {
    render(<SlaChip ticket={{ ...baseTicket, ...overrides }} />);
    expectReadable(`SLA ${state}`, screen.getByTestId('ticket-sla-tk-1').className, [], QUEUE_BASES);
  });
});

// WCAG 1.4.11: the edge of a field is what says that it can be changed.
describe('the border of the status and of the priority field clears 3:1 in both themes', () => {
  it.each([
    ...Object.keys(statusConfig).map((value) => ['status', value]),
    ...Object.keys(priorityConfig).map((value) => ['priority', value]),
  ])('%s %s', (field, value) => {
    const ticket = { ...baseTicket, [field]: value } as TicketDetail;
    render(
      <TicketTriageControls
        ticket={ticket} config={null} assignees={null} merged={false} canWrite
        statusValue={ticket.status} statusColor={null} onStatusChange={vi.fn()} onCustomStatusChange={vi.fn()} onPriorityChange={vi.fn()} onAssign={vi.fn()}
      />
    );
    const classes = screen.getByTestId(`ticket-workbench-${field}`).className.split(/\s+/);
    const edge = classes.filter((c) => /^border-[a-z]/.test(c)).map((c) => c.replace('border-', 'text-')).join(' ');
    const fill = classes.filter((c) => c.startsWith('bg-')).join(' ');
    for (const theme of ['light', 'dark'] as const) {
      expect(worstContrast(theme, edge, [], PANE_BASES).ratio, `${theme}, against the page`).toBeGreaterThanOrEqual(3);
      // Urgent is filled with the colour of its own edge: there the fill is the edge.
      if (value !== 'urgent') expect(worstContrast(theme, `${edge} ${fill}`, [], PANE_BASES).ratio, `${theme}, against its fill`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('other queue and pane labels clear 4.5:1 in both themes', () => {
  it('Merged and checklist-complete row chips', () => {
    render(
      <TicketQueueList
        tickets={[{ ...baseTicket, mergedIntoTicketId: 'tk-9', checklist: { done: 3, total: 3 } }]}
        selectedId={null}
        onSelect={vi.fn()}
        loading={false}
      />
    );
    expectReadable('Merged chip', screen.getByTestId('ticket-row-merged-tk-1').className, [], QUEUE_BASES);
    expectReadable('checklist complete chip', screen.getByTestId('ticket-checklist-chip-tk-1').className, [], QUEUE_BASES);
  });

  it('Wants a person chip on a queue row and in the focus header, in a tone of its own (#13240 W07)', () => {
    const assist = { entryPoint: 'form' as const, wantsPerson: true, blocking: false, ownerDisplayName: null, deviceHostname: null, contactHint: null, hasConversation: false };
    render(
      <TicketQueueList tickets={[{ ...baseTicket, assist }]} selectedId="tk-1" onSelect={vi.fn()} loading={false} />
    );
    const row = screen.getByTestId('ticket-row-wants-person-tk-1');
    expectReadable('Wants a person row chip', row.className, [], QUEUE_BASES);

    const detail = {
      ...baseTicket, assist, description: null, submittedBy: null, submitterName: 'Pat', submitterEmail: null,
      pendingReason: null, resolutionNote: null, resolvedAt: null, comments: [], alertLinks: [],
    } as TicketDetail;
    render(
      <>
        {ticketHeader(detail, {
          t: ((key: string) => key) as never, assignees: null, merged: false, canEdit: false, canManage: false, canMove: false, otherOrgSelected: false,
          editingSubject: false, setEditingSubject: vi.fn(), onSubjectSave: vi.fn(), onAssign: vi.fn(),
          onOpenMove: vi.fn(), onOpenMerge: vi.fn(), onOpenDelete: vi.fn(), banners: [], aside: null,
        }).facts}
      </>
    );
    const header = screen.getByTestId('ticket-workbench-wants-person');
    expectReadable('Wants a person header chip', header.className, [], PANE_BASES);

    // The attention tone (DESIGN.md chip-warning): not the Merged chip's or the
    // selected row's primary tint.
    for (const chip of [row, header]) {
      expect(chip.className).toContain('text-warning-ink');
      expect(chip.className).not.toMatch(/primary/);
    }
  });

  it('SLA timer "met" state', () => {
    const detail = {
      ...baseTicket, status: 'resolved', firstResponseAt: inMinutes(-30), responseDueAt: inMinutes(-10),
      description: null, submittedBy: null, submitterName: null, submitterEmail: null, pendingReason: null,
      resolutionNote: null, resolvedAt: inMinutes(-5), comments: [], alertLinks: [],
    } as TicketDetail;
    render(<SlaTimers ticket={detail} />);
    const met = screen.getByText('Met');
    expectReadable('SLA met', met.className, [], PANE_BASES);
  });
});

// Status colour only for status: red means a breach, amber means pending or
// at risk. Priority and type chips are neutral, and every chip is on tokens.
describe('ticket chips use tokens, and colour only for status', () => {
  const RAW_PALETTE = /(^|[\s'"`:])(text|bg|border|ring)-(red|orange|amber|yellow|green|emerald|sky|blue|violet|purple|pink|rose|lime|teal|cyan|indigo|fuchsia|slate|gray|zinc|neutral|stone)-\d{2,3}/;

  it('no tickets component paints with a raw Tailwind palette colour', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(import.meta.dirname)) {
      if (!/\.(tsx|ts)$/.test(file) || file.includes('.test.')) continue;
      const source = readFileSync(join(import.meta.dirname, file), 'utf8');
      source.split('\n').forEach((line, i) => { if (RAW_PALETTE.test(line)) offenders.push(`${file}:${i + 1}`); });
    }
    expect(offenders).toEqual([]);
  });

  it.each(Object.entries(priorityConfig))('priority %s carries no status colour', (_priority, { color }) => {
    expect(color).not.toMatch(/(warning|destructive|success|primary)/);
  });

  it.each(Object.entries(TICKET_TYPE_CHIP_CLASS))('type %s is neutral', (_type, classes) => {
    expect(classes).not.toMatch(/(warning|destructive|success|primary|info)/);
  });

  it('urgent stands out from high, and high from low, without colour', () => {
    expect(priorityConfig.urgent.color).toContain('bg-foreground');
    expect(priorityConfig.high.color).not.toBe(priorityConfig.low.color);
  });
});

// The fills --warning and --success are 2.2:1 and 3.4–3.7:1 as text on light
// surfaces. Tickets text uses the *-ink tokens (or -foreground on a fill).
describe('tickets components never paint text with a bright fill token', () => {
  it('has no bare text-warning / text-success classes', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(import.meta.dirname)) {
      if (!file.endsWith('.tsx') || file.includes('.test.')) continue;
      const source = readFileSync(join(import.meta.dirname, file), 'utf8');
      source.split('\n').forEach((line, i) => {
        if (/(^|[\s'"`:])text-(warning|success)(\/\d+)?(?=[\s'"`]|$)/.test(line)) offenders.push(`${file}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('internal-note text on the amber wash clears 4.5:1 in both themes', () => {
  const template = { id: 'tpl-1', name: 'Hi', body: 'Hello', category: null, sortOrder: 0, isActive: true };

  it('composer: selected internal mode, banner, idle reply mode, Attach and Canned responses', () => {
    render(
      <TicketComposer
        requesterName="Pat"
        onSend={vi.fn().mockResolvedValue(undefined)}
        onUploadAttachment={vi.fn()}
        templates={[template]}
      />
    );
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    const wash = screen.getByTestId('ticket-composer').className;
    expectReadable('internal mode control', screen.getByTestId('ticket-composer-tab-internal').className, [wash], PANE_BASES);
    expectReadable('internal banner', screen.getByTestId('ticket-composer-internal-banner').className, [wash], PANE_BASES);
    expectReadable('reply mode control (idle)', screen.getByTestId('ticket-composer-tab-reply').className, [wash], PANE_BASES);
    expectReadable('Attach', screen.getByTestId('ticket-composer-attach').className, [wash], PANE_BASES);
    expectReadable('Canned responses', screen.getByTestId('canned-picker-button').className, [wash], PANE_BASES);
  });

  it('feed: the Internal label and the meta line of an internal comment', () => {
    const comment: TicketComment = {
      id: 'int-1', userId: 'u-1', portalUserId: null, authorName: 'Sam', authorType: 'user',
      commentType: 'internal', content: 'Note', isPublic: false, oldValue: null, newValue: null,
      createdAt: '2026-06-01T10:00:00.000Z', editedAt: '2026-06-01T11:00:00.000Z',
    };
    render(<TicketFeed comments={[comment]} />);
    const card = screen.getByTestId('ticket-comment-int-1');
    const label = within(card).getByText('Internal');
    const meta = label.parentElement as HTMLElement;
    expectReadable('Internal label', label.className, [card.className, meta.className], PANE_BASES);
    // Date, "edited" and the Edit/Delete actions inherit the meta line's color.
    expectReadable('internal comment meta line', meta.className, [card.className], PANE_BASES);
  });
});
