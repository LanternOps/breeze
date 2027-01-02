import '@/lib/i18n';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';

import { FilterValueEditor } from './FilterValueEditor';
import { V2_FILTER_FIELDS, getFieldDef } from './filterFields';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the device filter catalog and its pickers', () => {
  it('FilterValueEditor renders correct control per field type', () => {
    const numField = getFieldDef('metrics.cpuPercent')!;
    const onChange = vi.fn();
    const { unmount: u1 } = render(
      <FilterValueEditor
        field={numField}
        condition={{ field: 'metrics.cpuPercent', operator: 'greaterThan', value: 50 }}
        onChange={onChange}
      />
    );
    expect(screen.getByTestId('value-number-input')).toBeDefined();
    u1();

    const enumField = getFieldDef('osType')!;
    const { unmount: u2 } = render(
      <FilterValueEditor
        field={enumField}
        condition={{ field: 'osType', operator: 'equals', value: 'windows' }}
        onChange={onChange}
      />
    );
    expect(screen.getByTestId('value-enum-select')).toBeDefined();
    u2();

    render(
      <FilterValueEditor
        field={enumField}
        condition={{ field: 'osType', operator: 'in', value: ['windows'] }}
        onChange={onChange}
      />
    );
    expect(screen.getByTestId('value-multi-input')).toBeDefined();
  });

  it('catalog covers spec section 5.1 Tier 1 fields', () => {
    const required = [
      'hostname', 'displayName', 'status', 'osType', 'deviceRole', 'tags',
      'agentVersion', 'lastSeenAt', 'daysSinceEnrolled', 'software.installed',
      'software.notInstalled', 'metrics.cpuPercent', 'metrics.diskPercent',
      'orgId', 'siteId'
    ];
    const keys = new Set(V2_FILTER_FIELDS.map(f => f.key));
    for (const k of required) {
      expect(keys.has(k), `missing field ${k}`).toBe(true);
    }
  });

  it('catalog exposes deviceFunction as a core enum over the shared SSOT keys (Fleet Designer W02)', () => {
    const field = V2_FILTER_FIELDS.find(f => f.key === 'deviceFunction');
    expect(field).toBeDefined();
    expect(field!.category).toBe('core');
    expect(field!.type).toBe('enum');
    expect(field!.enumValues).toContain('file_server');
    expect(field!.enumValues?.[field!.enumValues.length - 1]).toBe('unknown');
  });

  // ---- Spec 4.1 — Org picker renders names ----
  it('org picker renders names not UUIDs', () => {
    const orgs = [
      { id: '11111111-1111-1111-1111-111111111111', name: 'PWC Arlington' },
      { id: '22222222-2222-2222-2222-222222222222', name: 'Thorne' }
    ];
    const onChange = vi.fn();
    render(
      <FilterValueEditor
        field={getFieldDef('orgId')!}
        condition={{ field: 'orgId', operator: 'in', value: [] }}
        onChange={onChange}
        orgs={orgs}
      />
    );
    expect(screen.getByTestId('filter-org-picker')).toBeDefined();
    // Each org option's label should be the name.
    expect(screen.getByTestId(`filter-org-picker-option-${orgs[0].id}`).textContent).toContain('PWC Arlington');
    expect(screen.getByTestId(`filter-org-picker-option-${orgs[1].id}`).textContent).toContain('Thorne');

    fireEvent.click(screen.getByTestId(`filter-org-picker-option-${orgs[0].id}`));
    expect(onChange).toHaveBeenCalled();
    const next = onChange.mock.calls[0][0];
    expect(next.operator).toBe('in');
    expect(next.value).toEqual([orgs[0].id]);
  });

  // ---- Spec 4.2 — Software multi-select add + remove ----
  it('software multi-select adds and removes selected items', () => {
    const onChange = vi.fn();
    const options = ['Quickbooks Desktop', 'ESET Endpoint', 'Huntress Agent'];
    const { rerender } = render(
      <FilterValueEditor
        field={getFieldDef('software.installed')!}
        condition={{ field: 'software.installed', operator: 'hasAny', value: [] }}
        onChange={onChange}
        softwareOptions={options}
      />
    );
    expect(screen.getByTestId('filter-software-picker')).toBeDefined();
    expect(screen.getByTestId('filter-software-all')).toBeDefined();
    expect(screen.getByTestId('filter-software-any')).toBeDefined();

    fireEvent.click(screen.getByTestId('filter-software-option-Quickbooks Desktop'));
    expect(onChange).toHaveBeenCalled();
    const afterAdd = onChange.mock.calls[0][0];
    expect(afterAdd.value).toEqual(['Quickbooks Desktop']);

    // Re-render with the added state and remove it.
    rerender(
      <FilterValueEditor
        field={getFieldDef('software.installed')!}
        condition={{ field: 'software.installed', operator: 'hasAny', value: ['Quickbooks Desktop'] }}
        onChange={onChange}
        softwareOptions={options}
      />
    );
    fireEvent.click(screen.getByTestId('filter-software-remove-Quickbooks Desktop'));
    const afterRemove = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(afterRemove.value).toEqual([]);

    // All/Any combinator toggle flips operator.
    fireEvent.click(screen.getByTestId('filter-software-all'));
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0];
    expect(lastCall.operator).toBe('hasAll');
  });

  // The server answers with 50 names at most, and the list shows 50 at most.
  it.each([[49, false], [50, true], [80, true]])('with %i program names, saying that a search finds others: %s', (count, says) => {
    render(
      <FilterValueEditor
        field={getFieldDef('software.installed')!}
        condition={{ field: 'software.installed', operator: 'hasAny', value: [] }}
        onChange={vi.fn()}
        softwareOptions={Array.from({ length: count }, (_, i) => `Program ${i}`)}
        onSoftwareSearch={vi.fn()}
      />
    );
    const search = screen.getByTestId('filter-software-search');
    if (says) expect(search).toHaveAccessibleDescription('Up to 50 programs are listed. Type more of the name to find others.');
    else expect(search).not.toHaveAccessibleDescription();
  });

  it('says that the program names could not be read, and not that none match', () => {
    render(
      <FilterValueEditor
        field={getFieldDef('software.installed')!}
        condition={{ field: 'software.installed', operator: 'hasAny', value: [] }}
        onChange={vi.fn()}
        softwareOptions={[]}
        softwareFailed
        onSoftwareSearch={vi.fn()}
      />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('The programs could not be loaded. Change the name to try again.');
    expect(screen.queryByText('No matches')).toBeNull();
  });

  // #1459 — typing in the software picker calls onSoftwareSearch so the parent
  // can debounce-fetch matching names from the server-side endpoint.
  it('software picker calls onSoftwareSearch as the user types', () => {
    const onSoftwareSearch = vi.fn();
    render(
      <FilterValueEditor
        field={getFieldDef('software.installed')!}
        condition={{ field: 'software.installed', operator: 'hasAny', value: [] }}
        onChange={vi.fn()}
        softwareOptions={[]}
        onSoftwareSearch={onSoftwareSearch}
      />
    );

    fireEvent.change(screen.getByTestId('filter-software-search'), {
      target: { value: 'chrome' }
    });

    expect(onSoftwareSearch).toHaveBeenCalledWith('chrome');
  });
});
