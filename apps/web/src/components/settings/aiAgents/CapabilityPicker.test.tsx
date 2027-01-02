import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AI_AGENT_TOOL_ALLOWLIST_MAX, type AgentCeilingDto, type AgentToolCatalogDto, type AiAgentKind } from '@breeze/shared';
import CapabilityPicker from './CapabilityPicker';
import { buildCapFixtureCatalog, CAP_FIXTURE_OPS_PER_CAPABILITY, capFixtureKeys, capFixtureOpKey } from './allowlistCap.fixtures';
import type { AgentCeilingState } from './useAgentToolCatalog';

// Same fixture as capabilityModel.test.ts (Task 7) — kept identical so both
// suites exercise the same catalog shape.
const catalog: AgentToolCatalogDto = {
  capabilities: [
    { id: 'services_startup', tone: 'standard' },
    { id: 'scripts_commands', tone: 'standard' },
  ],
  tools: [
    {
      name: 'manage_services',
      capability: 'services_startup',
      tier: 3,
      readOnly: false,
      operations: [
        { key: 'manage_services:list', action: 'list', tier: 2, readOnly: true, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false },
        { key: 'manage_services:restart', action: 'restart', tier: 3, readOnly: false, policyDecidable: true, actEligible: true, actRequiresAuthorizedScripts: false },
        { key: 'manage_services:stop', action: 'stop', tier: 3, readOnly: false, policyDecidable: true, actEligible: false, actRequiresAuthorizedScripts: false },
      ],
    },
    {
      name: 'run_script',
      capability: 'scripts_commands',
      tier: 3,
      readOnly: false,
      operations: [{ key: 'run_script', action: null, tier: 3, readOnly: false, policyDecidable: false, actEligible: true, actRequiresAuthorizedScripts: true }],
    },
    {
      name: 'query_devices',
      capability: 'scripts_commands',
      tier: 1,
      readOnly: true,
      operations: [{ key: 'query_devices', action: null, tier: 1, readOnly: true, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false }],
    },
  ],
  presets: { triage: ['manage_services:restart'], patch: ['run_script'], helpdesk: [], designer: [], research: [], troubleshoot: [] },
  unreachableTools: ['manage_ai_agents'],
};

function renderPicker(overrides: {
  entries?: string[];
  ceiling?: AgentCeilingDto | null;
  onChange?: (entries: string[]) => void;
  showToolNames?: boolean;
  kind?: AiAgentKind;
} = {}) {
  const onChange = overrides.onChange ?? vi.fn();
  const utils = render(
    <CapabilityPicker
      catalog={catalog}
      ceiling={overrides.ceiling ?? null}
      kind={overrides.kind ?? 'triage'}
      mode="shadow"
      entries={overrides.entries ?? []}
      onChange={onChange}
      showToolNames={overrides.showToolNames}
    />,
  );
  return { ...utils, onChange };
}

describe('CapabilityPicker', () => {
  it('names the capability that each box gives', () => {
    renderPicker();

    expect(screen.getByRole('checkbox', { name: 'Services and startup items' })).toBe(screen.getByTestId('capability-checkbox-services_startup'));
    const names = screen.getAllByRole('checkbox').map((box) => box.getAttribute('aria-label'));
    expect(names.every(Boolean)).toBe(true);
    expect(new Set(names).size).toBe(names.length);
  });

  it('persists a scoped entry when a single operation checkbox is checked', () => {
    const { onChange } = renderPicker();

    fireEvent.click(screen.getByTestId('operation-checkbox-manage_services:restart'));

    expect(onChange).toHaveBeenCalledWith(['manage_services:restart']);
  });

  it('tri-state capability checkbox selects all mutating operations, then clears on a second click', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="triage" mode="shadow" entries={[]} onChange={onChange} />,
    );

    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.arrayContaining(['manage_services:restart', 'manage_services:stop']),
    );
    const firstEntries = onChange.mock.calls[0][0] as string[];
    expect(firstEntries).toHaveLength(2);

    rerender(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="triage" mode="shadow" entries={firstEntries} onChange={onChange} />,
    );

    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('disables an operation outside the ceiling and shows the not-in-ceiling badge', () => {
    renderPicker({ ceiling: { toolAllowlist: ['manage_services:restart'], supervisedActionKeys: [], scriptIds: [] } });

    const stopCheckbox = screen.getByTestId('operation-checkbox-manage_services:stop') as HTMLInputElement;
    expect(stopCheckbox.disabled).toBe(true);

    const row = screen.getByTestId('operation-row-manage_services:stop');
    expect(row).toHaveTextContent('Not in partner baseline');

    const restartCheckbox = screen.getByTestId('operation-checkbox-manage_services:restart') as HTMLInputElement;
    expect(restartCheckbox.disabled).toBe(false);
  });

  it('keeps a checked operation outside the ceiling enabled, so a stale grant can still be unchecked', () => {
    const { onChange } = renderPicker({
      entries: ['manage_services:stop'],
      ceiling: { toolAllowlist: ['manage_services:restart'], supervisedActionKeys: [], scriptIds: [] },
    });

    const stopCheckbox = screen.getByTestId('operation-checkbox-manage_services:stop') as HTMLInputElement;
    expect(stopCheckbox.checked).toBe(true);
    expect(stopCheckbox.disabled).toBe(false);
    expect(screen.getByTestId('operation-row-manage_services:stop')).toHaveTextContent('Not in partner baseline');

    fireEvent.click(stopCheckbox);

    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('lists an unrecognised entry with a reason and removes it on click', () => {
    const { onChange } = renderPicker({ entries: ['restart_spooler'] });

    const unrecognised = screen.getByTestId('capability-picker-unrecognised');
    expect(unrecognised).toHaveTextContent('restart_spooler');

    fireEvent.click(screen.getByTestId('capability-picker-unrecognised-remove-restart_spooler'));

    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('summarises selected operations in the footer sentence', () => {
    renderPicker({ entries: ['manage_services:restart', 'manage_services:stop'] });

    const summary = screen.getByTestId('capability-picker-summary');
    expect(summary).toHaveTextContent('2 operations');
    expect(summary).toHaveTextContent('1 capability');
    expect(summary).toHaveTextContent('2 approval requests');
  });

  it('pluralises the operations and capability nouns independently — singular case', () => {
    renderPicker({ entries: ['run_script'] });

    const summary = screen.getByTestId('capability-picker-summary');
    expect(summary).toHaveTextContent('1 operation across 1 capability');
    expect(summary).not.toHaveTextContent('1 operations');
    expect(summary).not.toHaveTextContent('1 capabilities');
    // The breakdown inside the parentheses pluralises too (#5048 QA), and is
    // joined with the locale's list conjunction, like the review card's copy.
    expect(summary).toHaveTextContent('(1 approval request and 0 logged proposals)');
    expect(summary).not.toHaveTextContent('1 approval requests');
  });

  it('search narrows to the matching operations, not the whole capability (#5048 QA)', () => {
    renderPicker();

    fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: 'restart' } });

    expect(screen.getByTestId('operation-row-manage_services:restart')).toBeInTheDocument();
    expect(screen.queryByTestId('operation-row-manage_services:stop')).not.toBeInTheDocument();
    expect(screen.queryByTestId('capability-row-scripts_commands')).not.toBeInTheDocument();
  });

  it('while a search narrows a capability, its header checkbox and count act on the visible operations only (#5064 review)', () => {
    const { onChange } = renderPicker();
    fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: 'restart' } });

    expect(screen.getByTestId('capability-row-services_startup')).toHaveTextContent('0 of 1 operation');
    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));

    expect(onChange).toHaveBeenLastCalledWith(['manage_services:restart']);
  });

  it('search on the capability label keeps every operation in that capability visible', () => {
    renderPicker();

    fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: 'Services and startup' } });

    expect(screen.getByTestId('operation-row-manage_services:restart')).toBeInTheDocument();
    expect(screen.getByTestId('operation-row-manage_services:stop')).toBeInTheDocument();
  });

  it('act mode: a script-gated run_script reads as an approval request with the script-gate note until a script is authorized (#5048 QA)', () => {
    const { rerender } = render(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="patch" mode="act" entries={['run_script']} onChange={vi.fn()} />,
    );
    const row = screen.getByTestId('operation-row-run_script');
    expect(row).toHaveTextContent('Approval request');
    expect(row).not.toHaveTextContent('Executes unattended');
    expect(screen.getByTestId('operation-note-run_script')).toBeInTheDocument();
    expect(screen.getByTestId('capability-picker-summary')).toHaveTextContent('1 approval request');

    rerender(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="patch" mode="act" entries={['run_script']} onChange={vi.fn()} authorizedScriptCount={1} />,
    );
    expect(screen.getByTestId('operation-row-run_script')).toHaveTextContent('Executes unattended');
    expect(screen.queryByTestId('operation-note-run_script')).not.toBeInTheDocument();
    expect(screen.getByTestId('capability-picker-summary')).toHaveTextContent('1 unattended');
  });

  it('pluralises the always-on read-only tools count', () => {
    renderPicker();

    const alwaysOn = screen.getByTestId('capability-picker-always-on');
    expect(alwaysOn).toHaveTextContent('1 read-only tool');
    expect(alwaysOn).not.toHaveTextContent('1 read-only tools');
  });

  it('pluralises the per-capability "x of y operations" text on a single-operation capability', () => {
    renderPicker();

    const row = screen.getByTestId('capability-row-scripts_commands');
    expect(row).toHaveTextContent('0 of 1 operation');
    expect(row).not.toHaveTextContent('0 of 1 operations');
  });

  it('hides the literal operation key until Show tool names is toggled on', () => {
    renderPicker({ entries: ['manage_services:restart'] });

    expect(screen.queryByText('manage_services:restart')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('capability-picker-show-names'));

    expect(screen.getByText('manage_services:restart')).toBeInTheDocument();
  });

  it('resyncs which capability is pre-expanded when kind changes after mount', () => {
    const { rerender } = render(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="triage" mode="shadow" entries={[]} onChange={vi.fn()} />,
    );

    // triage's preset only touches services_startup — scripts_commands starts collapsed.
    expect(screen.queryByTestId('operation-row-run_script')).not.toBeInTheDocument();

    rerender(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="patch" mode="shadow" entries={[]} onChange={vi.fn()} />,
    );

    // patch's preset touches scripts_commands (run_script) — it must now be pre-expanded, not just moved into view.
    expect(screen.getByTestId('operation-row-run_script')).toBeInTheDocument();
  });

  it('shows "Applied" once every in-ceiling preset key is selected, even when the ceiling excludes another preset key', () => {
    // The triage preset is just `manage_services:restart`, so extend it here
    // via a ceiling-scoped catalog with a two-key preset to exercise the
    // partial-ceiling case.
    const twoKeyPresetCatalog: AgentToolCatalogDto = {
      ...catalog,
      presets: { triage: ['manage_services:restart', 'manage_services:stop'], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
    };
    const ceiling: AgentCeilingDto = { toolAllowlist: ['manage_services:restart'], supervisedActionKeys: [], scriptIds: [] };

    render(
      <CapabilityPicker
        catalog={twoKeyPresetCatalog}
        ceiling={ceiling}
        kind="triage"
        mode="shadow"
        entries={['manage_services:restart']}
        onChange={vi.fn()}
      />,
    );

    const applyButton = screen.getByTestId('capability-picker-recommended-apply') as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
    expect(applyButton).toHaveTextContent('Applied');
  });

  it('flags a read-only entry as Unrecognised with its own reason, preserves it across an unrelated change, and only drops it via Remove', () => {
    const { onChange } = renderPicker({ entries: ['query_devices'] });

    const unrecognised = screen.getByTestId('capability-picker-unrecognised');
    expect(unrecognised).toHaveTextContent('query_devices');
    expect(unrecognised).toHaveTextContent('Read-only: always available to the agent, so this entry has no effect.');

    fireEvent.click(screen.getByTestId('operation-checkbox-manage_services:restart'));
    expect(onChange).toHaveBeenLastCalledWith(['manage_services:restart', 'query_devices']);

    fireEvent.click(screen.getByTestId('capability-picker-unrecognised-remove-query_devices'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  // Fleet Designer (W01) — read-only kind with no mutating capabilities to
  // choose: the picker shows only the always-on read-only tools plus a note,
  // never the selectable capability list.
  it('renders only the always-on section and a note for a designer kind, hiding the selectable list', () => {
    renderPicker({ kind: 'designer' });

    expect(screen.getByTestId('capability-picker-always-on')).toBeInTheDocument();
    expect(screen.getByText('Query devices')).toBeInTheDocument();
    expect(
      screen.getByText(
        'The Fleet designer reaches every read-only tool and one report tool. It has no mutating capabilities to choose.',
      ),
    ).toBeInTheDocument();

    expect(screen.queryByTestId('capability-picker-list')).toBeNull();
    expect(screen.queryByTestId('capability-picker-recommended')).toBeNull();
    expect(screen.queryByTestId('capability-picker-search')).toBeNull();
    expect(screen.queryByTestId('capability-picker-more')).toBeNull();
  });
});

// #13113 / #13237 — the API refuses a toolAllowlist longer than
// AI_AGENT_TOOL_ALLOWLIST_MAX (a payload bound); the picker must stop there
// instead of building a selection the save will bounce with a raw validation
// error. Every number below is derived from the constant via the fixture.
describe('CapabilityPicker — tool permission bound (#13113)', () => {
  const MAX = AI_AGENT_TOOL_ALLOWLIST_MAX;
  const PER = CAP_FIXTURE_OPS_PER_CAPABILITY;
  const bigCatalog = buildCapFixtureCatalog();

  /** Controlled like the real forms: every onChange is fed back as `entries`. */
  function CappedHarness({
    initial,
    onChange,
    catalog: harnessCatalog = bigCatalog,
  }: {
    initial: string[];
    onChange: (entries: string[]) => void;
    catalog?: AgentToolCatalogDto;
  }) {
    const [entries, setEntries] = useState(initial);
    return (
      <CapabilityPicker
        catalog={harnessCatalog}
        ceiling={null}
        kind="triage"
        mode="shadow"
        entries={entries}
        onChange={(next) => {
          onChange(next);
          setEntries(next);
        }}
      />
    );
  }

  const refusal = () => screen.queryByTestId('capability-picker-allowlist-refused');
  /** The en `allowlistCapRefused_*` sentence, exactly. */
  const refusedText = (added: number, left: number) =>
    added === 1
      ? `That would add 1 tool permission, and this agent has room for ${left} more. An agent can have at most ${MAX} tool permissions. Untick capabilities it doesn't need first.`
      : `That would add ${added} tool permissions, and this agent has room for ${left} more. An agent can have at most ${MAX} tool permissions. Untick capabilities it doesn't need first.`;
  const lastEntries = (onChange: ReturnType<typeof vi.fn>) => onChange.mock.lastCall?.[0] as string[];
  const fourFull = () => [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c'), ...capFixtureKeys('cap_d')];

  it('the fixture is built from the constant: four capabilities reach the bound exactly, the fifth passes it', () => {
    expect(Number.isInteger(MAX / 4)).toBe(true);
    expect(PER).toBe(MAX / 4);
    const mutating = bigCatalog.tools.flatMap((tool) => tool.operations.filter((op) => !op.readOnly));
    expect(mutating).toHaveLength(5 * PER);
    expect(fourFull()).toHaveLength(MAX);
  });

  it('shows no allowlist counter', () => {
    render(<CappedHarness initial={fourFull()} onChange={vi.fn()} />);
    expect(screen.queryByTestId('capability-picker-allowlist-count')).toBeNull();
    expect(screen.queryByText(/tool permissions selected/i)).toBeNull();
  });

  it('ticks four capabilities up to the bound, then refuses the fifth and says why', () => {
    const onChange = vi.fn();
    render(<CappedHarness initial={[]} onChange={onChange} />);

    for (const id of ['cap_a', 'cap_b', 'cap_c', 'cap_d']) {
      fireEvent.click(screen.getByTestId(`capability-checkbox-${id}`));
    }
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(lastEntries(onChange)).toEqual(fourFull());
    expect(lastEntries(onChange)).toHaveLength(MAX);
    expect(refusal()).toBeNull();

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_e'));
    expect(onChange).toHaveBeenCalledTimes(4);
    expect((screen.getByTestId('capability-checkbox-cap_e') as HTMLInputElement).checked).toBe(false);
    expect(refusal()?.textContent).toBe(refusedText(PER, 0));
  });

  it('refuses a single operation at the bound, and clears the refusal once the selection shrinks', () => {
    const onChange = vi.fn();
    render(<CappedHarness initial={fourFull()} onChange={onChange} />);

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_e', 0)}`));
    expect(onChange).not.toHaveBeenCalled();
    expect(refusal()?.textContent).toBe(refusedText(1, 0));

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_a', 0)}`));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(lastEntries(onChange)).toEqual(fourFull().filter((k) => k !== capFixtureOpKey('cap_a', 0)));
    expect(lastEntries(onChange)).toHaveLength(MAX - 1);
    expect(refusal()).toBeNull();
  });

  it('quotes the room actually left when a capability would only partly fit', () => {
    const onChange = vi.fn();
    const initial = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c'), ...capFixtureKeys('cap_d').slice(0, PER / 2)];
    render(<CappedHarness initial={initial} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_e'));
    expect(onChange).not.toHaveBeenCalled();
    expect(refusal()?.textContent).toBe(refusedText(PER, PER / 2));
  });

  it('refuses the recommended preset past the bound, and says so beside its button', () => {
    const onChange = vi.fn();
    render(<CappedHarness initial={fourFull()} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('capability-picker-recommended-apply'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('capability-picker-recommended')).toContainElement(refusal());
    expect(refusal()?.textContent).toBe(refusedText(1, 0));
  });

  it('counts unrecognised entries the save carries toward the bound, and keeps them on an unrelated change', () => {
    const onChange = vi.fn();
    const lastOfD = capFixtureOpKey('cap_d', PER - 1);
    const initial = [...fourFull().filter((k) => k !== lastOfD), 'retired_tool'];
    expect(initial).toHaveLength(MAX);
    render(<CappedHarness initial={initial} onChange={onChange} />);

    fireEvent.click(screen.getByTestId(`operation-checkbox-${lastOfD}`));
    expect(onChange).not.toHaveBeenCalled();
    expect(refusal()?.textContent).toBe(refusedText(1, 0));

    // An unrelated shrink goes through and carries the unrecognised entry over.
    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_a', 0)}`));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(lastEntries(onChange)).toHaveLength(MAX - 1);
    expect(lastEntries(onChange).at(-1)).toBe('retired_tool');

    // Only Remove drops it.
    fireEvent.click(screen.getByTestId('capability-picker-unrecognised-remove-retired_tool'));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(lastEntries(onChange)).toHaveLength(MAX - 2);
    expect(lastEntries(onChange)).not.toContain('retired_tool');
  });

  it('does not read a bare multi-operation entry expanding on save as an addition (an untick still goes through)', () => {
    const onChange = vi.fn();
    // `tool_cap_a` (bare) stands for all PER cap_a operations: 3·PER + 6 raw
    // entries, MAX + 5 once the next change writes them out one per operation.
    const initial = ['tool_cap_a', ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c'), ...capFixtureKeys('cap_d'), ...capFixtureKeys('cap_e').slice(0, 5)];
    render(<CappedHarness initial={initial} onChange={onChange} />);

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_e', 0)}`));
    expect(refusal()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(lastEntries(onChange)).toHaveLength(MAX + 4);
    expect(lastEntries(onChange)).not.toContain('tool_cap_a');
  });

  it('drops a refusal once the entries change from outside the picker', () => {
    const full = fourFull();
    const props = { catalog: bigCatalog, ceiling: null, kind: 'triage' as const, mode: 'shadow' as const, onChange: vi.fn() };
    const { rerender } = render(<CapabilityPicker {...props} entries={full} />);
    fireEvent.click(screen.getByTestId('capability-checkbox-cap_e'));
    expect(refusal()?.textContent).toBe(refusedText(PER, 0));

    // The guided flow hands a fresh array with the same entries on every
    // render; that alone must not wipe the refusal.
    rerender(<CapabilityPicker {...props} entries={[...full]} />);
    expect(refusal()?.textContent).toBe(refusedText(PER, 0));

    rerender(<CapabilityPicker {...props} entries={capFixtureKeys('cap_a')} />);
    expect(refusal()).toBeNull();
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it('still lets an agent already over the bound be opened and reduced', () => {
    const onChange = vi.fn();
    const over = [...fourFull(), ...capFixtureKeys('cap_e')];
    expect(over).toHaveLength(MAX + PER);
    render(<CappedHarness initial={over} onChange={onChange} />);
    expect((screen.getByTestId('capability-checkbox-cap_e') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_e', 0)}`));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(lastEntries(onChange)).toHaveLength(MAX + PER - 1);

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_d'));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(lastEntries(onChange)).toHaveLength(MAX - 1);
    expect(refusal()).toBeNull();
  });
});

// #13237 W1.6 — ticking the header of a capability whose catalog `tone` is
// 'high' asks first. Which capability is high comes from the catalog only:
// `highCatalog` is the file's fixture with one capability's tone raised, and
// `catalog` (all standard) is its twin, used to compute what an unconfirmed
// tick produces.
describe('CapabilityPicker — high-impact header confirmation (#13237)', () => {
  const highCatalog: AgentToolCatalogDto = {
    ...catalog,
    capabilities: catalog.capabilities.map((c) => (c.id === 'services_startup' ? { ...c, tone: 'high' as const } : c)),
  };
  const highCap = highCatalog.capabilities.find((c) => c.tone === 'high')!.id;
  const standardCap = highCatalog.capabilities.find((c) => c.tone === 'standard')!.id;
  const highOps = highCatalog.tools
    .filter((tool) => tool.capability === highCap)
    .flatMap((tool) => tool.operations.filter((op) => !op.readOnly).map((op) => op.key));
  const HIGH_LABEL = 'Services and startup items';

  const dialog = () => screen.queryByTestId('capability-high-impact-confirm');
  const header = (id: string) => screen.getByTestId(`capability-checkbox-${id}`) as HTMLInputElement;
  const cancel = () => within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' });
  const grant = () => screen.getByTestId('capability-high-impact-confirm-grant');
  const expectedMessage = (count: number) =>
    count === 1
      ? `${HIGH_LABEL} is a high-impact capability. This adds 1 operation this agent can use.`
      : `${HIGH_LABEL} is a high-impact capability. This adds ${count} operations this agent can use.`;

  /** What ticking `capabilityId`'s header does on the all-standard twin, where nothing asks. */
  function unconfirmedTick(capabilityId: string, entries: string[], search?: string): string[] {
    const onChange = vi.fn();
    const { unmount } = render(
      <CapabilityPicker catalog={catalog} ceiling={null} kind="triage" mode="shadow" entries={entries} onChange={onChange} />,
    );
    if (search) fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: search } });
    fireEvent.click(screen.getByTestId(`capability-checkbox-${capabilityId}`));
    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    unmount();
    return onChange.mock.calls[0]![0] as string[];
  }

  function renderHigh(entries: string[] = []) {
    const onChange = vi.fn();
    render(<CapabilityPicker catalog={highCatalog} ceiling={null} kind="triage" mode="shadow" entries={entries} onChange={onChange} />);
    return onChange;
  }

  it('the fixture has one high and one standard capability, and the high one has more than one operation', () => {
    expect(highCatalog.capabilities.filter((c) => c.tone === 'high')).toHaveLength(1);
    expect(highOps.length).toBeGreaterThan(1);
  });

  it('ticking a high header from none opens the confirmation, names the capability and counts the operations, and changes nothing yet', () => {
    const onChange = renderHigh();
    fireEvent.click(header(highCap));

    expect(dialog()).not.toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    const box = within(screen.getByRole('dialog'));
    expect(box.getByRole('heading').textContent).toBe(`Grant ${HIGH_LABEL} operations?`);
    expect(box.getByText(expectedMessage(highOps.length))).toBeInTheDocument();
    expect(grant().textContent).toBe('Grant');
    expect(header(highCap).checked).toBe(false);
  });

  it('Cancel drops the change: no onChange, header unchanged', () => {
    const onChange = renderHigh();
    fireEvent.click(header(highCap));
    fireEvent.click(cancel());

    expect(dialog()).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(header(highCap).checked).toBe(false);
    expect(header(highCap).indeterminate).toBe(false);
  });

  it('Confirm commits exactly what an unconfirmed tick produces', () => {
    const expected = unconfirmedTick(highCap, []);
    expect(expected).toEqual(highOps);

    const onChange = renderHigh();
    fireEvent.click(header(highCap));
    fireEvent.click(grant());

    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(expected);
  });

  it('from "some" to "all" asks too, counting only the operations not yet held', () => {
    const held = [highOps[0]!];
    const expected = unconfirmedTick(highCap, held);
    expect(expected).toHaveLength(highOps.length);

    const onChange = renderHigh(held);
    expect(header(highCap).indeterminate).toBe(true);
    fireEvent.click(header(highCap));

    expect(within(screen.getByRole('dialog')).getByText(expectedMessage(highOps.length - held.length))).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(grant());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(expected);
  });

  it('under a search that leaves one operation visible, the count is 1 and Confirm adds exactly that operation', () => {
    const search = 'restart';
    const expected = unconfirmedTick(highCap, [], search);
    expect(expected).toEqual(['manage_services:restart']);

    const onChange = renderHigh();
    fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: search } });
    fireEvent.click(header(highCap));

    expect(within(screen.getByRole('dialog')).getByText(expectedMessage(1))).toBeInTheDocument();
    fireEvent.click(grant());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(expected);
  });

  it('a click the payload bound would refuse shows the refusal and no dialog', () => {
    const MAX = AI_AGENT_TOOL_ALLOWLIST_MAX;
    const PER = CAP_FIXTURE_OPS_PER_CAPABILITY;
    const capCatalog = buildCapFixtureCatalog({ cap_e: 'high' });
    const highCapId = capCatalog.capabilities.find((c) => c.tone === 'high')!.id;
    const others = capCatalog.capabilities.filter((c) => c.id !== highCapId).flatMap((c) => capFixtureKeys(c.id));
    expect(others).toHaveLength(MAX);

    const onChange = vi.fn();
    render(<CapabilityPicker catalog={capCatalog} ceiling={null} kind="triage" mode="shadow" entries={others} onChange={onChange} />);
    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCapId}`));

    expect(dialog()).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('capability-picker-allowlist-refused').textContent).toBe(
      `That would add ${PER} tool permissions, and this agent has room for 0 more. An agent can have at most ${MAX} tool permissions. Untick capabilities it doesn't need first.`,
    );
  });

  it('the same high header under the bound does ask (control for the refusal case)', () => {
    const capCatalog = buildCapFixtureCatalog({ cap_e: 'high' });
    const highCapId = capCatalog.capabilities.find((c) => c.tone === 'high')!.id;
    const onChange = vi.fn();
    render(<CapabilityPicker catalog={capCatalog} ceiling={null} kind="triage" mode="shadow" entries={[]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCapId}`));

    expect(dialog()).not.toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByTestId('capability-picker-allowlist-refused')).toBeNull();
  });

  it('unticking a high header does not ask', () => {
    const onChange = renderHigh(highOps);
    expect(header(highCap).checked).toBe(true);
    fireEvent.click(header(highCap));

    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual([]);
  });

  it('ticking a standard header does not ask', () => {
    const expected = unconfirmedTick(standardCap, []);
    expect(expected).toEqual(['run_script']);
    const onChange = renderHigh();
    fireEvent.click(header(standardCap));

    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(expected);
  });

  it('ticking a single operation of a high capability does not ask', () => {
    const onChange = renderHigh();
    fireEvent.click(screen.getByTestId(`operation-checkbox-${highOps[0]}`));

    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual([highOps[0]]);
  });

  it('Recommended does not ask, even when its preset sits in a high capability', () => {
    const preset = highCatalog.presets.triage;
    expect(preset.length).toBeGreaterThan(0);
    expect(preset.every((key) => highOps.includes(key))).toBe(true);
    const onChange = renderHigh();
    fireEvent.click(screen.getByTestId('capability-picker-recommended-apply'));

    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(preset);
  });
});

// #13252 review — the held high-impact tick must describe the selection as it
// stands when Grant is pressed, not as it stood when the header was clicked:
// the catalog (flow tools load after the base catalog) and the ceiling (an org
// row's baseline resolves after mount) can both change while the dialog is open.
describe('CapabilityPicker — high-impact confirmation against the current selection (#13252 review)', () => {
  type Ceiling = AgentCeilingDto | null;
  // The file's fixture with one capability raised to high, and a third
  // mutating operation on it so a ceiling can exclude some of them.
  const highCatalog: AgentToolCatalogDto = {
    ...catalog,
    capabilities: catalog.capabilities.map((c) => (c.id === 'services_startup' ? { ...c, tone: 'high' as const } : c)),
    tools: catalog.tools.map((tool) =>
      tool.name === 'manage_services'
        ? {
            ...tool,
            operations: [
              ...tool.operations,
              { key: 'manage_services:start', action: 'start', tier: 3, readOnly: false, policyDecidable: true, actEligible: false, actRequiresAuthorizedScripts: false },
            ],
          }
        : tool,
    ),
  };
  const standardTwin: AgentToolCatalogDto = {
    ...highCatalog,
    capabilities: highCatalog.capabilities.map((c) => ({ ...c, tone: 'standard' as const })),
  };
  const highCap = highCatalog.capabilities.find((c) => c.tone === 'high')!.id;
  const standardCap = highCatalog.capabilities.find((c) => c.tone === 'standard')!.id;
  const opsOf = (cat: AgentToolCatalogDto, capabilityId: string) =>
    cat.tools.filter((t) => t.capability === capabilityId).flatMap((t) => t.operations.filter((op) => !op.readOnly).map((op) => op.key));
  const highOps = opsOf(highCatalog, highCap);
  const standardOp = opsOf(highCatalog, standardCap)[0]!;
  // A manual flow the base catalog does not know yet; useAgentToolCatalog
  // appends it once the flows list loads.
  const FLOW = 'flow__x';
  const withFlow: AgentToolCatalogDto = {
    ...highCatalog,
    tools: [
      ...highCatalog.tools,
      {
        name: FLOW,
        capability: standardCap,
        tier: 3,
        readOnly: false,
        operations: [{ key: FLOW, action: null, tier: 3, readOnly: false, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false }],
      },
    ],
  };
  const ceilingOf = (toolAllowlist: string[]): AgentCeilingDto => ({ toolAllowlist, supervisedActionKeys: [], scriptIds: [] });

  const dialog = () => screen.queryByTestId('capability-high-impact-confirm');
  const grant = () => screen.getByTestId('capability-high-impact-confirm-grant');
  const message = (count: number) =>
    count === 1
      ? 'Services and startup items is a high-impact capability. This adds 1 operation this agent can use.'
      : `Services and startup items is a high-impact capability. This adds ${count} operations this agent can use.`;

  function picker(props: { catalog: AgentToolCatalogDto; ceiling?: Ceiling; entries: string[]; onChange: (e: string[]) => void }) {
    return (
      <CapabilityPicker
        catalog={props.catalog}
        ceiling={props.ceiling ?? null}
        kind="triage"
        mode="shadow"
        entries={props.entries}
        onChange={props.onChange}
      />
    );
  }

  /** What ticking the header does on the all-standard twin, where nothing asks. */
  function ordinaryTick(entries: string[], ceiling: Ceiling): string[] {
    const onChange = vi.fn();
    const { unmount } = render(picker({ catalog: standardTwin, ceiling, entries, onChange }));
    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCap}`));
    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    unmount();
    return onChange.mock.calls[0]![0] as string[];
  }

  it('a flow entry the catalog learns about while the dialog is open survives Grant', () => {
    const entries = [FLOW, standardOp];
    const onChange = vi.fn();
    const { rerender } = render(picker({ catalog: highCatalog, entries, onChange }));
    // Before the flows load, the flow entry is unrecognised but kept.
    expect(screen.getByTestId('capability-picker-unrecognised')).toHaveTextContent(FLOW);

    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCap}`));
    expect(within(screen.getByRole('dialog')).getByText(message(highOps.length))).toBeInTheDocument();

    rerender(picker({ catalog: withFlow, entries, onChange }));
    expect(screen.queryByTestId('capability-picker-unrecognised')).toBeNull();
    fireEvent.click(grant());

    expect(onChange).toHaveBeenCalledTimes(1);
    const sent = onChange.mock.calls[0]![0] as string[];
    expect(sent).toContain(FLOW);
    expect([...sent].sort()).toEqual([...highOps, standardOp, FLOW].sort());
    expect(dialog()).toBeNull();
  });

  it('a ceiling change while the dialog is open that changes what the tick adds keeps it open with the new count, and commits nothing', () => {
    const onChange = vi.fn();
    const { rerender } = render(picker({ catalog: highCatalog, ceiling: null, entries: [], onChange }));
    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCap}`));
    expect(within(screen.getByRole('dialog')).getByText(message(highOps.length))).toBeInTheDocument();

    const ceiling = ceilingOf(['manage_services:restart']);
    rerender(picker({ catalog: highCatalog, ceiling, entries: [], onChange }));
    fireEvent.click(grant());

    expect(onChange).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(within(screen.getByRole('dialog')).getByText(message(1))).toBeInTheDocument();

    // The second Grant agrees with what the dialog now shows, so it commits.
    fireEvent.click(grant());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(['manage_services:restart']);
    expect(dialog()).toBeNull();
  });

  it('entries changing from outside while the dialog is open cancel it', () => {
    const onChange = vi.fn();
    const { rerender } = render(picker({ catalog: highCatalog, entries: [], onChange }));
    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCap}`));
    expect(dialog()).not.toBeNull();

    rerender(picker({ catalog: highCatalog, entries: [standardOp], onChange }));
    expect(dialog()).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('with a ceiling, the count is exactly the in-ceiling operations not yet held', () => {
    const ceiling = ceilingOf(['manage_services:restart', 'manage_services:start']);
    const held = ['manage_services:restart'];
    const expected = ordinaryTick(held, ceiling);
    expect([...expected].sort()).toEqual(['manage_services:restart', 'manage_services:start']);

    const onChange = vi.fn();
    render(picker({ catalog: highCatalog, ceiling, entries: held, onChange }));
    fireEvent.click(screen.getByTestId(`capability-checkbox-${highCap}`));
    expect(within(screen.getByRole('dialog')).getByText(message(1))).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(grant());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(expected);
  });

  it('every in-ceiling operation already held (header "some" through a stale out-of-ceiling grant): no dialog, the ordinary tick runs', () => {
    const ceiling = ceilingOf(['manage_services:restart', 'manage_services:start']);
    const held = ['manage_services:restart', 'manage_services:start', 'manage_services:stop'];
    const expected = ordinaryTick(held, ceiling);

    const onChange = vi.fn();
    render(picker({ catalog: highCatalog, ceiling, entries: held, onChange }));
    const box = screen.getByTestId(`capability-checkbox-${highCap}`) as HTMLInputElement;
    expect(box.indeterminate).toBe(true);
    fireEvent.click(box);

    expect(dialog()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toEqual(expected);
    expect([...expected].sort()).toEqual([...held].sort());
  });
});

// #13236 W2 (T2.10) — the review row: a capability the operator chose in full
// that has in-ceiling operations the agent does not hold says so, and only
// once the ceiling question is settled. Fixture: `services_startup` has two
// mutating operations (restart, stop); `scripts_commands` has one (run_script)
// and sits collapsed under "More capabilities" for a triage agent.
describe('CapabilityPicker — ungranted operations review row (#13236 W2, T2.10)', () => {
  const ceilingOf = (toolAllowlist: string[]): AgentCeilingDto => ({ toolAllowlist, supervisedActionKeys: [], scriptIds: [] });
  const row = (capId: string) => screen.queryByTestId(`capability-ungranted-ops-${capId}`);

  function renderReview(props: {
    entries: string[];
    chosen: string[];
    ceiling?: AgentCeilingDto | null;
    ceilingState: AgentCeilingState;
  }) {
    const onChange = vi.fn();
    const onChosenChange = vi.fn();
    const element = (entries: string[]) => (
      <CapabilityPicker
        catalog={catalog}
        ceiling={props.ceiling ?? null}
        ceilingState={props.ceilingState}
        kind="triage"
        mode="shadow"
        entries={entries}
        onChange={onChange}
        chosenCapabilities={props.chosen}
        onChosenChange={onChosenChange}
      />
    );
    const utils = render(element(props.entries));
    return { ...utils, onChange, onChosenChange, rerenderWith: (entries: string[]) => utils.rerender(element(entries)) };
  }

  it('partner draft: a chosen capability missing one operation reads exactly "1 ungranted operation to review" and offers Review', () => {
    renderReview({ entries: ['manage_services:restart'], chosen: ['services_startup'], ceilingState: 'not_applicable' });

    expect(row('services_startup')?.textContent).toBe('1 ungranted operation to review');
    const capRow = within(screen.getByTestId('capability-row-services_startup'));
    expect(capRow.getByTestId('capability-ungranted-ops-review-services_startup').textContent).toBe('Review');
    expect(capRow.getByTestId('capability-ungranted-ops-stop-services_startup').textContent).toBe('Stop tracking');
  });

  it('pluralises the count', () => {
    renderReview({ entries: [], chosen: ['services_startup'], ceilingState: 'not_applicable' });
    expect(row('services_startup')?.textContent).toBe('2 ungranted operations to review');
  });

  it('Review expands a collapsed capability and marks the ungranted operation; ticking it is an ordinary edit and the row goes', () => {
    const { onChange, onChosenChange, rerenderWith } = renderReview({
      entries: [],
      chosen: ['scripts_commands'],
      ceilingState: 'not_applicable',
    });
    expect(row('scripts_commands')?.textContent).toBe('1 ungranted operation to review');
    // Collapsed (not in the triage preset): its operations are not rendered yet.
    expect(screen.queryByTestId('operation-row-run_script')).toBeNull();
    expect(screen.queryByTestId('capability-ungranted-op-run_script')).toBeNull();

    fireEvent.click(screen.getByTestId('capability-ungranted-ops-review-scripts_commands'));

    const opRow = screen.getByTestId('operation-row-run_script');
    expect(within(opRow).getByTestId('capability-ungranted-op-run_script').textContent).toBe('Not granted');
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('operation-checkbox-run_script'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(['run_script']);
    // Already chosen, and the commit made it "all": the live set keeps it.
    expect(onChosenChange).not.toHaveBeenCalled();

    rerenderWith(['run_script']);
    expect(row('scripts_commands')).toBeNull();
    expect(screen.queryByTestId('capability-ungranted-op-run_script')).toBeNull();
  });

  it('marks the ungranted operation with an id-safe test id, and only that one', () => {
    renderReview({ entries: ['manage_services:restart'], chosen: ['services_startup'], ceilingState: 'not_applicable' });
    expect(screen.queryByTestId('capability-ungranted-op-manage_services-stop')).toBeNull();
    fireEvent.click(screen.getByTestId('capability-ungranted-ops-review-services_startup'));
    expect(screen.getByTestId('capability-ungranted-op-manage_services-stop').textContent).toBe('Not granted');
    expect(screen.queryByTestId('capability-ungranted-op-manage_services-restart')).toBeNull();
  });

  it('no row for a capability that is not chosen', () => {
    renderReview({ entries: ['manage_services:restart'], chosen: [], ceilingState: 'not_applicable' });
    expect(row('services_startup')).toBeNull();
  });

  it('organization draft, resolved: no row when the ceiling lacks the missing operation, a row when it holds it', () => {
    const lacks = renderReview({
      entries: ['manage_services:restart'],
      chosen: ['services_startup'],
      ceiling: ceilingOf(['manage_services:restart', 'run_script']),
      ceilingState: 'resolved',
    });
    expect(row('services_startup')).toBeNull();
    lacks.unmount();

    renderReview({
      entries: ['manage_services:restart'],
      chosen: ['services_startup'],
      ceiling: ceilingOf(['manage_services', 'run_script']),
      ceilingState: 'resolved',
    });
    expect(row('services_startup')?.textContent).toBe('1 ungranted operation to review');
  });

  it.each(['loading', 'failed'] as const)('organization draft, %s: no row, whatever the ceiling holds', (ceilingState) => {
    const holds = renderReview({
      entries: ['manage_services:restart'],
      chosen: ['services_startup'],
      ceiling: ceilingOf(['manage_services', 'run_script']),
      ceilingState,
    });
    expect(row('services_startup')).toBeNull();
    holds.unmount();
    renderReview({ entries: ['manage_services:restart'], chosen: ['services_startup'], ceiling: null, ceilingState });
    expect(row('services_startup')).toBeNull();
  });

  it('organization draft, resolved with no baseline (ceiling null, the row is inert): no row', () => {
    renderReview({ entries: ['manage_services:restart'], chosen: ['services_startup'], ceiling: null, ceilingState: 'resolved' });
    expect(row('services_startup')).toBeNull();
  });
});

// #13236 W2 (T2.11) — the live chosen set. After a commit that goes through,
// each capability the commit touched is judged again over the whole capability
// (no search filter, in-ceiling, flows excluded): made "all" → added; an
// operation or the header unticked → removed. Anything else leaves it alone.
describe('CapabilityPicker — the live chosen set (#13236 W2, T2.11)', () => {
  /** Controlled like the real forms: both callbacks are fed back. */
  function ChosenHarness({
    initialEntries,
    initialChosen,
    onChange,
    onChosenChange,
    catalog: harnessCatalog = catalog,
  }: {
    initialEntries: string[];
    initialChosen: string[];
    onChange: (entries: string[]) => void;
    onChosenChange: (next: string[]) => void;
    catalog?: AgentToolCatalogDto;
  }) {
    const [entries, setEntries] = useState(initialEntries);
    const [chosen, setChosen] = useState(initialChosen);
    return (
      <CapabilityPicker
        catalog={harnessCatalog}
        ceiling={null}
        ceilingState="not_applicable"
        kind="triage"
        mode="shadow"
        entries={entries}
        onChange={(next) => {
          onChange(next);
          setEntries(next);
        }}
        chosenCapabilities={chosen}
        onChosenChange={(next) => {
          onChosenChange(next);
          setChosen(next);
        }}
      />
    );
  }

  function renderChosen(initialEntries: string[], initialChosen: string[], harnessCatalog?: AgentToolCatalogDto) {
    const onChange = vi.fn();
    const onChosenChange = vi.fn();
    render(
      <ChosenHarness
        initialEntries={initialEntries}
        initialChosen={initialChosen}
        onChange={onChange}
        onChosenChange={onChosenChange}
        catalog={harnessCatalog}
      />,
    );
    return { onChange, onChosenChange };
  }

  it('ticking a header to "all" with no search adds the id', () => {
    const { onChange, onChosenChange } = renderChosen([], ['scripts_commands']);
    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['scripts_commands', 'services_startup']);
  });

  it('under a search, a header tick that leaves the whole capability short of "all" does not add it', () => {
    const { onChange, onChosenChange } = renderChosen([], []);
    fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: 'restart' } });
    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChange).toHaveBeenLastCalledWith(['manage_services:restart']);
    expect(onChosenChange).not.toHaveBeenCalled();
  });

  it('under a search, a header tick that completes the whole capability adds it', () => {
    const { onChange, onChosenChange } = renderChosen(['manage_services:stop'], []);
    fireEvent.change(screen.getByTestId('capability-picker-search'), { target: { value: 'restart' } });
    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChange).toHaveBeenLastCalledWith(['manage_services:restart', 'manage_services:stop']);
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['services_startup']);
  });

  it('a commit the payload bound refuses changes nothing', () => {
    const fourFull = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c'), ...capFixtureKeys('cap_d')];
    expect(fourFull).toHaveLength(AI_AGENT_TOOL_ALLOWLIST_MAX);
    const { onChange, onChosenChange } = renderChosen(fourFull, ['cap_a'], buildCapFixtureCatalog());
    fireEvent.click(screen.getByTestId('capability-checkbox-cap_e'));
    expect(screen.getByTestId('capability-picker-allowlist-refused')).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    expect(onChosenChange).not.toHaveBeenCalled();
  });

  it('a Recommended click that completes a capability adds it', () => {
    const { onChange, onChosenChange } = renderChosen(['manage_services:stop'], []);
    fireEvent.click(screen.getByTestId('capability-picker-recommended-apply'));
    expect(onChange).toHaveBeenLastCalledWith(['manage_services:restart', 'manage_services:stop']);
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['services_startup']);
  });

  it('a Recommended click that does not complete a capability does not add it', () => {
    const { onChange, onChosenChange } = renderChosen([], []);
    fireEvent.click(screen.getByTestId('capability-picker-recommended-apply'));
    expect(onChange).toHaveBeenLastCalledWith(['manage_services:restart']);
    expect(onChosenChange).not.toHaveBeenCalled();
  });

  it('ticking the last missing operation individually adds it', () => {
    const { onChosenChange } = renderChosen(['manage_services:restart'], []);
    fireEvent.click(screen.getByTestId('operation-checkbox-manage_services:stop'));
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['services_startup']);
  });

  it('ticking one of several missing operations of a chosen capability keeps it chosen', () => {
    const { onChange, onChosenChange } = renderChosen([], ['services_startup']);
    fireEvent.click(screen.getByTestId('operation-checkbox-manage_services:stop'));
    expect(onChange).toHaveBeenLastCalledWith(['manage_services:stop']);
    expect(onChosenChange).not.toHaveBeenCalled();
  });

  it('unticking an operation of a chosen capability removes it', () => {
    const { onChosenChange } = renderChosen(['manage_services:restart', 'manage_services:stop'], ['scripts_commands', 'services_startup']);
    fireEvent.click(screen.getByTestId('operation-checkbox-manage_services:stop'));
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['scripts_commands']);
  });

  it('unticking the header of a chosen capability removes it', () => {
    const { onChange, onChosenChange } = renderChosen(['manage_services:restart', 'manage_services:stop'], ['services_startup']);
    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith([]);
  });

  it('a high-impact header adds the id after Confirm, never on Cancel', () => {
    const highCatalog: AgentToolCatalogDto = {
      ...catalog,
      capabilities: catalog.capabilities.map((c) => (c.id === 'services_startup' ? { ...c, tone: 'high' as const } : c)),
    };
    const { onChange, onChosenChange } = renderChosen([], [], highCatalog);

    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(onChosenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('capability-checkbox-services_startup'));
    expect(onChosenChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('capability-high-impact-confirm-grant'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['services_startup']);
  });

  it('a flow entry ticked in a capability does not change the chosen set', () => {
    const withFlow: AgentToolCatalogDto = {
      ...catalog,
      tools: [
        ...catalog.tools,
        {
          name: 'flow__x',
          capability: 'services_startup',
          tier: 3,
          readOnly: false,
          operations: [{ key: 'flow__x', action: null, tier: 3, readOnly: false, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false }],
        },
      ],
    };
    const { onChange, onChosenChange } = renderChosen(['manage_services:restart', 'manage_services:stop'], [], withFlow);
    fireEvent.click(screen.getByTestId('operation-checkbox-flow__x'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).not.toHaveBeenCalled();
  });

  it('the buttons of a row say which capability or entry they act on', () => {
    renderChosen(['manage_services:restart', 'retired_tool', 'gone_tool'], ['services_startup']);
    const row = within(screen.getByTestId('capability-row-services_startup'));
    expect(row.getByRole('button', { name: 'Review: Services and startup items' })).toBe(screen.getByTestId('capability-ungranted-ops-review-services_startup'));
    expect(row.getByRole('button', { name: 'Stop tracking: Services and startup items' })).toBe(screen.getByTestId('capability-ungranted-ops-stop-services_startup'));
    for (const entry of ['retired_tool', 'gone_tool']) {
      expect(screen.getByRole('button', { name: `Remove: ${entry}` })).toBe(screen.getByTestId(`capability-picker-unrecognised-remove-${entry}`));
    }
  });

  it('Stop tracking on the review row removes the id and does not touch the grant', () => {
    const { onChange, onChosenChange } = renderChosen(['manage_services:restart'], ['scripts_commands', 'services_startup']);
    fireEvent.click(screen.getByTestId('capability-ungranted-ops-stop-services_startup'));
    expect(onChange).not.toHaveBeenCalled();
    expect(onChosenChange).toHaveBeenCalledTimes(1);
    expect(onChosenChange).toHaveBeenLastCalledWith(['scripts_commands']);
    expect(screen.queryByTestId('capability-ungranted-ops-services_startup')).toBeNull();
  });
});
