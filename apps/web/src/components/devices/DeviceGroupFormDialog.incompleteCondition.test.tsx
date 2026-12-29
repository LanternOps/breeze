import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { i18n } from '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { FILTER_FIELDS } from '../filters/filterFields';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { runAction } from '@/lib/runAction';

// #14356: a dynamic group saves only a rule whose every condition is complete
// for its operator, at any nesting level.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('@/lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/runAction')>();
  return { ...actual, runAction: vi.fn(actual.runAction) };
});

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
const savedCall = (method: string) => mockFetch.mock.calls.find(([, options]) => options?.method === method);
const sentBody = (method: string) => JSON.parse(String(savedCall(method)![1]?.body));

const label = (key: string) => FILTER_FIELDS.find((f) => f.key === key)!.label;
const incomplete = (key: string) => i18n.t('devices:deviceGroupForm.conditionIncomplete', { field: label(key) });

const web: FilterCondition = { field: 'hostname', operator: 'contains', value: 'web' };
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { canManagePartnerWide: true } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.x` } as never,
  });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
  mockFetch.mockImplementation(async (_url, options) => {
    if (options?.method === 'POST' || options?.method === 'PATCH') {
      return response({ data: { id: 'group-1', name: 'Web' } }, options.method === 'POST' ? 201 : 200);
    }
    return response({ data: [], total: 0 });
  });
});

async function createWith(rule: FilterConditionGroup) {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1"
    initialFilter={rule} onClose={onClose} onSaved={onSaved} />);
  await settle();
  await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
  await userEvent.click(screen.getByTestId('group-form-submit'));
  return { onSaved, onClose };
}

describe('DeviceGroupFormDialog refuses a rule with an incomplete condition (#14356)', () => {
  it.each<[string, FilterConditionGroup, string]>([
    ['a blank text beside a complete condition', or(web, { field: 'displayName', operator: 'contains', value: '' }), 'displayName'],
    ['text of only spaces', and(web, { field: 'displayName', operator: 'equals', value: '   ' }), 'displayName'],
    ['an empty list', and(web, { field: 'tags', operator: 'hasAny', value: [] }), 'tags'],
    ['a number field with no number', and(web, { field: 'uptimeSeconds', operator: 'greaterThan', value: '' }), 'uptimeSeconds'],
    ['a yes/no field with neither yes nor no', and(web, { field: 'isHeadless', operator: 'equals', value: '' }), 'isHeadless'],
    ['a date-time that cannot be read', and(web, { field: 'lastSeenAt', operator: 'after', value: 'not a date' }), 'lastSeenAt'],
    ['a cleared date-time', and(web, { field: 'lastSeenAt', operator: 'before', value: '' }), 'lastSeenAt'],
    ['a range with one end blank', and(web, { field: 'enrolledAt', operator: 'between', value: { from: '2026-01-01', to: '' } as never }), 'enrolledAt'],
    ['a duration with no unit', and(web, { field: 'lastSeenAt', operator: 'withinLast', value: { amount: 7, unit: '' } as never }), 'lastSeenAt'],
    ['a duration with no amount', and(web, { field: 'lastSeenAt', operator: 'withinLast', value: { unit: 'days' } as never }), 'lastSeenAt'],
    ['an incomplete condition inside a nested group', and(web, or(web, and({ field: 'displayName', operator: 'contains', value: '' }))), 'displayName'],
  ])('refuses %s, names the condition and keeps the dialog open', async (_case, rule, field) => {
    const { onSaved, onClose } = await createWith(rule);

    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(incomplete(field));
    expect(screen.getByTestId('device-group-form-dialog')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(savedCall('POST')).toBeUndefined();
    expect(vi.mocked(runAction)).not.toHaveBeenCalled();
  });

  it('names the first incomplete condition in the order the builder shows it', async () => {
    await createWith(and(
      web,
      or(web, { field: 'uptimeSeconds', operator: 'equals', value: '' }),
      { field: 'displayName', operator: 'contains', value: '' },
    ));
    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(incomplete('uptimeSeconds'));
  });

  it('refuses a nested group with no conditions in it', async () => {
    await createWith(and(web, or()));
    expect(await screen.findByTestId('group-form-error'))
      .toHaveTextContent(i18n.t('devices:deviceGroupForm.conditionGroupEmpty'));
    expect(savedCall('POST')).toBeUndefined();
  });

  it('still asks for a condition when the rule has none', async () => {
    await createWith(and());
    expect(await screen.findByTestId('group-form-error'))
      .toHaveTextContent(i18n.t('devices:deviceGroupForm.conditionRequired'));
    expect(savedCall('POST')).toBeUndefined();
  });

  it('has both new messages in every locale', () => {
    for (const lng of ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR']) {
      const form = JSON.parse(readFileSync(resolve(__dirname, `../../locales/${lng}/devices.json`), 'utf8')).deviceGroupForm;
      expect(form.conditionIncomplete, `${lng} conditionIncomplete`).toContain('{{field}}');
      expect(form.conditionGroupEmpty, `${lng} conditionGroupEmpty`).toEqual(expect.stringMatching(/\S/));
    }
  });
});

describe('a number condition built in the dialog (#13119)', () => {
  const pick = async (key: string) => {
    await userEvent.click(screen.getByTestId('condition-field-button'));
    await userEvent.click(screen.getByTestId(`condition-field-${key}`));
  };

  it('is never saved with a number nobody typed; a typed 0 is saved', async () => {
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1"
      initialFilter={and(web)} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Idle');
    await pick('uptimeSeconds');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(incomplete('uptimeSeconds'));
    expect(savedCall('POST')).toBeUndefined();

    // Typed and erased again: still none.
    await userEvent.type(screen.getByTestId('value-number-input'), '5');
    await userEvent.clear(screen.getByTestId('value-number-input'));
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(savedCall('POST')).toBeUndefined();

    await userEvent.type(screen.getByTestId('value-number-input'), '0');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody('POST').filterConditions).toEqual(and({ field: 'uptimeSeconds', operator: 'equals', value: 0 }));
  });

  it.each([['hostname', 'value-text-input', 'web'], ['uptimeSeconds', 'value-number-input', '5'], ['lastSeenAt', 'value-date-input', '']])(
    'Enter in the value of %s does not save the group',
    async (key, box, typed) => {
      render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1"
        initialFilter={and(web)} onClose={vi.fn()} onSaved={vi.fn()} />);
      await settle();
      await userEvent.type(screen.getByTestId('group-name-input'), 'Idle');
      await pick(key);
      await userEvent.type(screen.getByTestId(box), `${typed}{Enter}`);
      expect(savedCall('POST')).toBeUndefined();
      expect(screen.queryByTestId('group-form-error')).toBeNull();
    },
  );
});

describe('DeviceGroupFormDialog saves a rule whose every condition is complete (#14356)', () => {
  it.each<[string, FilterConditionGroup]>([
    ['a rule made only of conditions that take no value', and(
      { field: 'hostname', operator: 'isNull', value: '' },
      { field: 'tags', operator: 'isEmpty', value: '' },
    )],
    ['a number of 0', and({ field: 'uptimeSeconds', operator: 'equals', value: 0 })],
    ['a yes/no of no', and({ field: 'isHeadless', operator: 'equals', value: false })],
    ['a readable date-time', and({ field: 'lastSeenAt', operator: 'after', value: '2026-01-01T10:00' })],
    ['a range with both ends', and({ field: 'enrolledAt', operator: 'between', value: { from: '2026-01-01', to: '2026-02-01' } as never })],
    ['a duration with an amount and a unit', and({ field: 'lastSeenAt', operator: 'withinLast', value: { amount: 7, unit: 'days' } })],
    ['a list with one item, in a nested group', and(web, or({ field: 'tags', operator: 'hasAny', value: ['prod'] }))],
  ])('saves %s as it is', async (_case, rule) => {
    const { onSaved } = await createWith(rule);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody('POST').filterConditions).toEqual(rule);
    expect(vi.mocked(runAction)).toHaveBeenCalled();
  });
});

describe('DeviceGroupFormDialog with a stored rule that holds a blank condition (#14356)', () => {
  const stored = or(web, { field: 'displayName', operator: 'contains', value: '' });
  const group = { id: 'group-1', orgId: 'org-1', ownerScope: 'organization' as const, name: 'Web', type: 'dynamic' as const, description: 'Old', filterConditions: stored };

  it('opens it as it is and saves a name change with the rule untouched', async () => {
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="edit" group={group} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    const values = screen.getAllByTestId('value-text-input');
    expect(values.map((input) => (input as HTMLInputElement).value)).toEqual(['web', '']);
    await userEvent.clear(screen.getByTestId('group-name-input'));
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web servers');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody('PATCH')).toEqual({ name: 'Web servers', type: 'dynamic', filterConditions: stored });
  });

  it('saves a name change on a group whose rule is still in the old rules form', async () => {
    const onSaved = vi.fn();
    const legacy = { ...group, filterConditions: null, rules: [{ field: 'hostname', operator: 'contains', value: '' }] };
    render(<DeviceGroupFormDialog open mode="edit" group={legacy as never} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.clear(screen.getByTestId('group-name-input'));
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web servers');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody('PATCH').filterConditions.conditions).toHaveLength(1);
  });

  it('refuses it once the rule is edited and the blank condition is still there', async () => {
    render(<DeviceGroupFormDialog open mode="edit" group={group} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    const [first] = screen.getAllByTestId('value-text-input');
    await userEvent.type(first!, '-01');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(incomplete('displayName'));
    expect(savedCall('PATCH')).toBeUndefined();
  });
});

describe('DeviceGroupFormDialog static groups (#14356)', () => {
  it('saves a static group whatever the hidden rule holds', async () => {
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1"
      initialFilter={and({ field: 'displayName', operator: 'contains', value: '' })} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByRole('button', { name: i18n.t('devices:deviceGroupsPage.static') }));
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(sentBody('POST')).toMatchObject({ type: 'static' });
    expect(sentBody('POST').filterConditions).toBeUndefined();
  });
});
