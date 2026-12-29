/**
 * Guard: every control of the report builder changes what Save sends. The test
 * walks the form as it is drawn, uses each control it finds, saves, and compares
 * the body with the one of the save before. So a control that changes nothing
 * fails here without anyone adding it to a list.
 *
 * Not walked: the live preview has no controls; the inside of the device group
 * card and the controls of a series have tests of their own; a customer contact
 * of a saved report is stored by its own click, not by Save.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ReportBuilder from './ReportBuilder';
import { BUILDER_REPORT_TYPES, type BuilderReportType } from './builderReportConfig';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}));
vi.mock('./ReportDeviceScopeField', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ReportDeviceScopeField')>()),
  ReportDeviceScopeField: ({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) => (
    <input type="checkbox" data-testid="device-group" checked={value.length > 0} onChange={() => onChange(value.length > 0 ? [] : ['group-1'])} />
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, statusText: '', json: async () => payload }) as unknown as Response;

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-1' });
  fetchMock.mockImplementation(async () => json({ data: { rows: [], rowCount: 0 } }));
});
afterEach(() => useOrgStore.setState({ currentOrgId: null }));

/** What Save (or, on the ad hoc page, Generate) sent; a preview is neither. */
const sent = () =>
  fetchMock.mock.calls
    .filter(([url]) => ['/reports', '/reports/r-1', '/reports/generate'].includes(url))
    .map(([, init]) => String((init as RequestInit).body))
    .filter((body) => !('previewRows' in (JSON.parse(body) as object)));

type Control = HTMLButtonElement | HTMLInputElement | HTMLSelectElement;
const LEAVES_OR_SAVES = ['report-builder-submit', 'report-builder-cancel', 'report-builder-preview'];
const drawn = () =>
  [...document.querySelectorAll<Control>('form :is(button, input, select, textarea, a[href], [role="button"], [role="switch"])')]
    .filter((control) => !LEAVES_OR_SAVES.includes(control.dataset.testid ?? '') && !control.closest('[data-testid^="report-recipient-contact-"]'));
const nameOf = (control: Control) =>
  control.dataset.testid || control.id || control.textContent?.trim() || control.getAttribute('placeholder') || '';
/** The chosen one of several: it is used once another one is chosen. */
const isChosen = (control: Control) => control.getAttribute('aria-pressed') === 'true';

let typed = 0;
const setValue = (control: Element, value: string) => fireEvent.change(control, { target: { value } });
const typeRecipient = () => setValue(document.querySelector('form input[type="email"]')!, `person-${++typed}@example.test`);
const datesOfPeriod = () => {
  setValue(screen.getByTestId('report-date-range-start'), '2026-01-05');
  setValue(screen.getByTestId('report-date-range-end'), '2026-01-20');
};

/** Each way of using a control; Save follows after each of them. */
function usesOf(control: Control): (() => void)[] {
  if (control instanceof HTMLSelectElement) {
    const values = [...control.options].map((option) => option.value).filter((value) => value !== control.value);
    return values.map((value) => () => {
      setValue(control, value);
      if (value === 'custom') datesOfPeriod();
    });
  }
  if (control instanceof HTMLInputElement && !['checkbox', 'radio'].includes(control.type)) {
    switch (control.type) {
      case 'date': return [() => setValue(control, control.dataset.testid?.endsWith('start') ? '2026-01-06' : '2026-01-21')];
      case 'time': return [() => setValue(control, '17:45')];
      case 'email': return [() => { typeRecipient(); fireEvent.keyDown(control, { key: 'Enter' }); }];
      default: return [() => setValue(control, `Text ${++typed}`)];
    }
  }
  return [() => {
    if (control.textContent === 'Add recipient') typeRecipient();
    fireEvent.click(control);
  }];
}

async function save(): Promise<string> {
  const before = sent().length;
  const button = screen.getByTestId('report-builder-submit');
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(sent()).toHaveLength(before + 1));
  await act(async () => {});
  return sent().at(-1)!;
}

/** Every key of a config that Save writes for a new report; a report's generator, its schedule or its delivery reads each. */
const READ_KEYS = ['dateRange', 'emailRecipients', 'filters', 'schedule'];

/** Uses every control, the ones that another control brings included, and names
 *  those that changed nothing and those that could not be used (always pressed). */
async function walk(skip: (name: string) => boolean = () => false) {
  const used = new Set<string>();
  const changedNothing: string[] = [];
  let last = await save();
  for (;;) {
    const controls = drawn().filter((control) => !skip(nameOf(control)));
    const names = controls.map(nameOf);
    // A control is known by its name, so two of one name would hide one of them.
    expect(names).not.toContain('');
    expect(names).toHaveLength(new Set(names).size);
    const open = controls.filter((control) => !used.has(nameOf(control)) && !isChosen(control));
    // Fields before buttons: a button can take the fields of another choice away.
    const next = open.find((control) => control.tagName !== 'BUTTON') ?? open[0];
    if (!next) {
      const notUsed = names.filter((name) => !used.has(name));
      const kinds = new Set([...used].map((name) => name.replace(/person-\d+@example\.test$/, '*')));
      return { used: [...kinds].sort(), problems: { changedNothing, notUsed }, last };
    }
    const name = nameOf(next);
    used.add(name);
    for (const use of usesOf(next)) {
      use();
      // Converting an address waits for the server.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      const body = await save();
      if (body === last) changedNothing.push(name);
      last = body;
    }
  }
}

const DELIVERY = [
  'Add recipient', 'Daily', 'Monthly', 'Weekly', 'name@company.com', 'report-builder-run-time', 'report-recipient-remove-*',
  'report-format-csv', 'report-format-excel', 'report-format-pdf', 'report-schedule-day-of-month', 'report-schedule-day-of-week',
];
const ofType = (type: BuilderReportType) =>
  type === 'alert_summary' || type === 'performance'
    ? ['report-date-range-end', 'report-date-range-preset', 'report-date-range-start']
    : ['device-group'];

describe('every control of the builder changes the body of the save', () => {
  it.each(BUILDER_REPORT_TYPES)('a new report: %s', async (type) => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'R', type }} onSubmit={vi.fn()} onCancel={vi.fn()} />);
    // The tiles bring other controls: they have a walk of their own.
    const { used, problems, last } = await walk((name) => name.startsWith('report-type-'));
    expect(problems).toEqual({ changedNothing: [], notUsed: [] });
    expect(used).toEqual([...DELIVERY, ...ofType(type), 'report-builder-name'].sort());
    const { config } = JSON.parse(last) as { config: object };
    expect(Object.keys(config).filter((key) => !READ_KEYS.includes(key))).toEqual([]);
  }, 30_000);

  it('the report type', async () => {
    render(<ReportBuilder mode="create" defaultValues={{ name: 'R' }} onSubmit={vi.fn()} />);
    const { used, problems } = await walk((name) => !name.startsWith('report-type-'));
    expect(problems).toEqual({ changedNothing: [], notUsed: [] });
    expect(used).toEqual(BUILDER_REPORT_TYPES.map((type) => `report-type-${type}`).sort());
  });

  it.each(BUILDER_REPORT_TYPES)('a saved report with old rules: %s', async (type) => {
    const baseConfig = { filterConditions: [{ id: 'f', logic: 'and', field: 'status', operator: 'is', value: 'x' }] };
    render(
      <ReportBuilder
        mode="edit" reportId="r-1" reportOrgId="org-1" baseConfig={baseConfig}
        defaultValues={{ name: 'R', type }} onSubmit={vi.fn()} onCancel={vi.fn()}
      />,
    );
    const { used, problems } = await walk();
    expect(problems).toEqual({ changedNothing: [], notUsed: [] });
    expect(used).toEqual([...DELIVERY, ...ofType(type), 'report-builder-name', 'report-recipient-convert-*', 'report-unapplied-rules-remove']
      // Converting an address takes its row away; the walk of a new report removes one.
      .filter((name) => name !== 'report-recipient-remove-*').sort());
  }, 30_000);

  it.each(BUILDER_REPORT_TYPES)('the ad hoc page, whose Generate sends the body: %s', async (type) => {
    render(<ReportBuilder mode="adhoc" defaultValues={{ type }} onSubmit={vi.fn()} onPreview={vi.fn()} />);
    const { used, problems } = await walk((name) => name.startsWith('report-type-'));
    expect(problems).toEqual({ changedNothing: [], notUsed: [] });
    expect(used).toEqual(ofType(type));
  });
});
