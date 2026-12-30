import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { groupReference } from '../../devices/deviceGroupMenuData';
import { devicesListHref } from '../../devices/list/devicesHref';
import TargetRow from './TargetRow';
import type { DraftRow } from './appliesToDraft';
import type { RowPreview } from './useAssignmentPreview';

const A1 = '11111111-1111-4111-8111-111111111111';
const SITE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const existing = (over: Partial<Extract<DraftRow, { kind: 'existing' }>> = {}): DraftRow => ({
  kind: 'existing',
  key: A1,
  assignment: { id: A1, level: 'site', targetId: SITE, priority: 4, roleFilter: null, osFilter: ['linux'] },
  ...over,
});

const handlers = () => ({ onEdit: vi.fn(), onRemove: vi.fn(), onRestore: vi.fn() });

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('TargetRow', () => {
  it('shows the level, the name and the filters, and edits a filter in place', () => {
    const h = handlers();
    render(<TargetRow row={existing()} name="HQ" {...h} />);
    const row = screen.getByTestId(`applies-to-row-${A1}`);
    expect(row).toHaveTextContent('Site');
    expect(row).toHaveTextContent('HQ');
    fireEvent.click(screen.getByRole('button', { name: 'Windows' }));
    expect(h.onEdit).toHaveBeenCalledWith({ osFilter: ['linux', 'windows'] });
  });

  it.each([
    ['organization', `/organizations/${SITE}`],
    ['site', `/settings/sites/${SITE}`],
    ['device_group', devicesListHref({ orgId: 'org-b', cls: 'agent', filter: groupReference(SITE) })],
    ['device', `/devices/${SITE}`],
  ] as const)('the name of a %s opens it', (level, href) => {
    render(<TargetRow row={existing({ assignment: { id: A1, level, targetId: SITE, priority: 4, roleFilter: null, osFilter: null } })} name="HQ" orgId="org-b" {...handlers()} />);
    expect(screen.getByRole('link', { name: 'HQ' })).toHaveAttribute('href', href);
  });

  it('a target whose name could not be read, and All organizations, are no links', () => {
    const { rerender } = render(<TargetRow row={existing()} name={null} {...handlers()} />);
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<TargetRow row={existing({ assignment: { id: A1, level: 'partner', targetId: SITE, priority: 4, roleFilter: null, osFilter: null } })} name={null} {...handlers()} />);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('keeps priority under Advanced', () => {
    const h = handlers();
    render(<TargetRow row={existing()} name="HQ" {...h} />);
    const priority = screen.getByTestId(`applies-to-row-priority-${A1}`);
    expect(priority.closest('details')).not.toBeNull();
    expect(priority).toHaveValue(4);
    fireEvent.change(priority, { target: { value: '9' } });
    expect(h.onEdit).toHaveBeenCalledWith({ priority: 9 });
  });

  it('ignores a priority outside 0 to 1000', () => {
    const h = handlers();
    render(<TargetRow row={existing()} name="HQ" {...h} />);
    fireEvent.change(screen.getByTestId(`applies-to-row-priority-${A1}`), { target: { value: '1001' } });
    fireEvent.change(screen.getByTestId(`applies-to-row-priority-${A1}`), { target: { value: '' } });
    expect(h.onEdit).not.toHaveBeenCalled();
  });

  it('marks a changed row, and a removed row offers Undo instead of editing', () => {
    const h = handlers();
    const { rerender } = render(<TargetRow row={existing({ edits: { priority: 1 } })} name="HQ" {...h} />);
    expect(screen.getByTestId(`applies-to-row-${A1}`)).toHaveAttribute('data-state', 'changed');
    fireEvent.click(screen.getByTestId(`applies-to-row-remove-${A1}`));
    expect(h.onRemove).toHaveBeenCalled();

    rerender(<TargetRow row={existing({ removed: true })} name="HQ" {...h} />);
    expect(screen.getByTestId(`applies-to-row-${A1}`)).toHaveAttribute('data-state', 'removed');
    expect(screen.queryByTestId(`applies-to-row-priority-${A1}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`applies-to-row-restore-${A1}`));
    expect(h.onRestore).toHaveBeenCalled();
  });

  it('names a partner row All organizations', () => {
    render(
      <TargetRow
        row={{ kind: 'added', key: 'added-1', level: 'partner', targetId: '', name: null, priority: 0, roleFilter: null, osFilter: null }}
        name={null}
        {...handlers()}
      />,
    );
    const row = screen.getByTestId('applies-to-row-added-1');
    expect(row).toHaveAttribute('data-state', 'added');
    expect(row).toHaveTextContent('All organizations');
  });

  it('a row the API refused says why', () => {
    render(<TargetRow row={existing()} name="HQ" problem="Assignment not found" {...handlers()} />);
    expect(screen.getByTestId(`applies-to-row-${A1}`)).toHaveTextContent('Assignment not found');
  });

  describe('role and OS on a device group row', () => {
    const GROUP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const added = (level: 'device_group' | 'site' | 'organization' | 'partner' | 'device'): DraftRow => ({
      kind: 'added', key: 'added-1', level, targetId: level === 'partner' ? '' : GROUP, name: null, priority: 0, roleFilter: null, osFilter: null,
    });
    const storedGroup = (over: Partial<Extract<DraftRow, { kind: 'existing' }>['assignment']> = {}, rowOver: Partial<Extract<DraftRow, { kind: 'existing' }>> = {}): DraftRow =>
      existing({ assignment: { id: A1, level: 'device_group', targetId: GROUP, priority: 0, roleFilter: null, osFilter: null, ...over }, ...rowOver });

    it('a new device group row offers no role or OS editor', () => {
      render(<TargetRow row={added('device_group')} name="Servers" {...handlers()} />);
      expect(screen.queryByRole('button', { name: 'Windows' })).toBeNull();
      expect(screen.queryByTestId('applies-to-row-role-os-hint-added-1')).toBeNull();
    });

    it('a stored device group row without role or OS offers none', () => {
      render(<TargetRow row={storedGroup()} name="Servers" {...handlers()} />);
      expect(screen.queryByRole('button', { name: 'Windows' })).toBeNull();
      expect(screen.queryByTestId(`applies-to-row-role-os-hint-${A1}`)).toBeNull();
    });

    it('a stored device group row with a role keeps the editor and the add-to-the-rule hint', () => {
      render(<TargetRow row={storedGroup({ roleFilter: ['server'] })} name="Servers" {...handlers()} />);
      expect(screen.getByRole('button', { name: 'Windows' })).toBeInTheDocument();
      expect(screen.getByTestId(`applies-to-row-role-os-hint-${A1}`)).toHaveTextContent("Add role or OS to the group's rule instead.");
    });

    it('clearing the last value of a stored group row keeps the editor until Apply', () => {
      render(<TargetRow row={storedGroup({ roleFilter: ['server'] }, { edits: { roleFilter: null } })} name="Servers" {...handlers()} />);
      expect(screen.getByRole('button', { name: 'Windows' })).toBeInTheDocument();
    });

    it('site, organization, partner and device rows keep the editor', () => {
      for (const level of ['site', 'organization', 'partner', 'device'] as const) {
        const { unmount } = render(<TargetRow row={added(level)} name="X" {...handlers()} />);
        expect(screen.getByRole('button', { name: 'Windows' })).toBeInTheDocument();
        expect(screen.queryByTestId('applies-to-row-role-os-hint-added-1')).toBeNull();
        unmount();
      }
    });
  });

  describe('assignment preview', () => {
    const ready = (over: Partial<Extract<RowPreview, { state: 'ready' }>> = {}): RowPreview => ({
      state: 'ready', count: 12, href: '/devices#site=abc', inOrganization: null, evaluating: false, ...over,
    });
    const admittedPreview = (groupWide: boolean, removalProposed: number): RowPreview =>
      ready({ admitted: { admitted: 3, removalProposed, admittedHref: '/devices#admitted', removalHref: '/devices#removal', groupWide } });

    it('a ready preview renders the count as a link to its href', () => {
      const { rerender } = render(<TargetRow row={existing()} name="HQ" preview={ready()} {...handlers()} />);
      const link = screen.getByTestId(`applies-to-row-count-${A1}`);
      expect(link).toHaveAttribute('href', '/devices#site=abc');
      expect(link).toHaveTextContent('12 devices you can see');
      rerender(<TargetRow row={existing()} name="HQ" preview={ready({ inOrganization: 'Contoso' })} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-count-${A1}`).textContent?.endsWith('in Contoso')).toBe(true);
    });

    it('an unavailable preview reads Count unavailable', () => {
      render(<TargetRow row={existing()} name="HQ" preview={{ state: 'unavailable' }} {...handlers()} />);
      const el = screen.getByTestId(`applies-to-row-count-${A1}`);
      expect(el).toHaveTextContent('Count unavailable');
      expect(el.textContent).not.toMatch(/0/);
    });

    it('counting and evaluating say so', () => {
      const { rerender } = render(<TargetRow row={existing()} name="HQ" preview={{ state: 'counting' }} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-count-${A1}`)).toHaveTextContent('Counting devices');
      rerender(<TargetRow row={existing()} name="HQ" preview={ready({ evaluating: true })} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-evaluating-${A1}`)).toHaveTextContent('Evaluating');
    });

    it('the admitted line links to the review list, and the removal line shows only when above 0', () => {
      const { rerender } = render(<TargetRow row={existing()} name="HQ" preview={admittedPreview(false, 2)} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-admitted-${A1}`)).toHaveAttribute('href', '/devices#admitted');
      expect(screen.getByTestId(`applies-to-row-admitted-${A1}`)).toHaveTextContent('apply to the 3 admitted devices');
      expect(screen.getByTestId(`applies-to-row-removal-${A1}`)).toHaveAttribute('href', '/devices#removal');
      expect(screen.getByTestId(`applies-to-row-removal-${A1}`)).toHaveTextContent('2 devices proposed for removal still apply');
      rerender(<TargetRow row={existing()} name="HQ" preview={admittedPreview(false, 0)} {...handlers()} />);
      expect(screen.queryByTestId(`applies-to-row-removal-${A1}`)).toBeNull();
    });

    it('an unreadable review list says only admitted devices', () => {
      render(<TargetRow row={existing()} name="HQ" preview={ready({ admitted: null })} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-admitted-${A1}`)).toHaveTextContent('apply only to admitted devices');
    });

    it('a group-wide admitted line says in this group', () => {
      render(<TargetRow row={existing()} name="HQ" preview={admittedPreview(true, 0)} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-admitted-${A1}`)).toHaveTextContent('admitted devices in this group');
    });

    it("the count's tooltip names the differences from policy reach", () => {
      render(<TargetRow row={existing()} name="HQ" preview={ready()} {...handlers()} />);
      expect(screen.getByTestId(`applies-to-row-count-${A1}`).getAttribute('title')).toContain('Policy reach also counts decommissioned devices');
    });

    it('a removed row shows no preview', () => {
      render(<TargetRow row={existing({ removed: true })} name="HQ" preview={ready()} {...handlers()} />);
      expect(screen.queryByTestId(`applies-to-row-count-${A1}`)).toBeNull();
    });
  });
});
