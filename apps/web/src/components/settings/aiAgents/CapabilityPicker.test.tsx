import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AI_AGENT_TOOL_ALLOWLIST_MAX, type AgentCeilingDto, type AgentToolCatalogDto, type AiAgentKind } from '@breeze/shared';
import CapabilityPicker from './CapabilityPicker';
import { buildCapFixtureCatalog, capFixtureKeys, capFixtureOpKey } from './allowlistCap.fixtures';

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

// #13113 — the API refuses a toolAllowlist longer than
// AI_AGENT_TOOL_ALLOWLIST_MAX; the picker must stop there instead of building
// a selection the save will bounce with a raw validation error.
describe('CapabilityPicker — tool permission cap (#13113)', () => {
  const bigCatalog = buildCapFixtureCatalog();

  /** Controlled like the real forms: every onChange is fed back as `entries`. */
  function CappedHarness({ initial, onChange }: { initial: string[]; onChange: (entries: string[]) => void }) {
    const [entries, setEntries] = useState(initial);
    return (
      <CapabilityPicker
        catalog={bigCatalog}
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

  const count = () => screen.getByTestId('capability-picker-allowlist-count');
  const refusal = () => screen.queryByTestId('capability-picker-allowlist-refused');

  it('the fixture has more in-ceiling mutating operations than the cap', () => {
    const mutating = bigCatalog.tools.flatMap((tool) => tool.operations.filter((op) => !op.readOnly));
    expect(mutating.length).toBeGreaterThan(AI_AGENT_TOOL_ALLOWLIST_MAX);
  });

  it('refuses the capability that would pass the cap when every capability is ticked, and says why', () => {
    const onChange = vi.fn();
    render(<CappedHarness initial={[]} onChange={onChange} />);

    for (const id of ['cap_a', 'cap_b', 'cap_c', 'cap_d']) {
      fireEvent.click(screen.getByTestId(`capability-checkbox-${id}`));
    }

    // Three capabilities fit exactly; the fourth never reaches onChange.
    expect(onChange).toHaveBeenCalledTimes(3);
    const last = onChange.mock.lastCall?.[0] as string[];
    expect(last).toHaveLength(AI_AGENT_TOOL_ALLOWLIST_MAX);
    expect(last.some((key) => key.startsWith('tool_cap_d:'))).toBe(false);
    expect((screen.getByTestId('capability-checkbox-cap_d') as HTMLInputElement).checked).toBe(false);
    expect(refusal()).toHaveTextContent(
      'That would add 100 tool permissions, and this agent has room for 0 more. An agent can have at most 300 tool permissions. Untick capabilities it doesn\'t need first.',
    );
    expect(count()).toHaveTextContent('300 of 300 tool permissions selected');
  });

  it('keeps the counter right after capability and single-operation toggles', () => {
    render(<CappedHarness initial={[]} onChange={vi.fn()} />);
    expect(count()).toHaveTextContent('0 of 300 tool permissions selected');

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_a'));
    expect(count()).toHaveTextContent('100 of 300 tool permissions selected');

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_a', 7)}`));
    expect(count()).toHaveTextContent('99 of 300 tool permissions selected');

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_b', 3)}`));
    expect(count()).toHaveTextContent('100 of 300 tool permissions selected');

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_a'));
    expect(count()).toHaveTextContent('101 of 300 tool permissions selected');
  });

  it('refuses a single operation at the cap, and clears the refusal once the selection shrinks', () => {
    const onChange = vi.fn();
    const full = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c')];
    render(<CappedHarness initial={full} onChange={onChange} />);

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_d', 0)}`));
    expect(onChange).not.toHaveBeenCalled();
    expect(refusal()).toHaveTextContent(
      'That would add 1 tool permission, and this agent has room for 0 more. An agent can have at most 300 tool permissions. Untick capabilities it doesn\'t need first.',
    );

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_a', 0)}`));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(refusal()).toBeNull();
    expect(count()).toHaveTextContent('299 of 300 tool permissions selected');
  });

  it('quotes the room actually left when a capability would only partly fit', () => {
    const onChange = vi.fn();
    const initial = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c').slice(0, 50)];
    render(<CappedHarness initial={initial} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_d'));
    expect(onChange).not.toHaveBeenCalled();
    expect(refusal()).toHaveTextContent('That would add 100 tool permissions, and this agent has room for 50 more.');
  });

  it('refuses the recommended preset past the cap, and says so beside its button', () => {
    const onChange = vi.fn();
    const full = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c')];
    render(<CappedHarness initial={full} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('capability-picker-recommended-apply'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('capability-picker-recommended')).toContainElement(refusal());
    expect(refusal()).toHaveTextContent('That would add 1 tool permission, and this agent has room for 0 more.');
  });

  it('counts unrecognised entries the save carries toward the cap', () => {
    const onChange = vi.fn();
    const initial = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c').slice(0, 99), 'retired_tool'];
    render(<CappedHarness initial={initial} onChange={onChange} />);
    expect(count()).toHaveTextContent('300 of 300 tool permissions selected');

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_c', 99)}`));
    expect(onChange).not.toHaveBeenCalled();
    expect(refusal()).toHaveTextContent('That would add 1 tool permission, and this agent has room for 0 more.');
  });

  it('does not read a bare multi-operation entry expanding on save as an addition (an untick still goes through)', () => {
    const onChange = vi.fn();
    // `tool_cap_a` (bare) stands for all 100 cap_a operations: 206 raw
    // entries, 305 once the next change writes them out one per operation.
    const initial = ['tool_cap_a', ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c'), ...capFixtureKeys('cap_d').slice(0, 5)];
    render(<CappedHarness initial={initial} onChange={onChange} />);

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_d', 0)}`));
    expect(refusal()).toBeNull();
    expect(onChange.mock.lastCall?.[0]).toHaveLength(304);
  });

  it('drops a refusal once the entries change from outside the picker', () => {
    const full = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c')];
    const props = { catalog: bigCatalog, ceiling: null, kind: 'triage' as const, mode: 'shadow' as const, onChange: vi.fn() };
    const { rerender } = render(<CapabilityPicker {...props} entries={full} />);
    fireEvent.click(screen.getByTestId('capability-checkbox-cap_d'));
    expect(refusal()).not.toBeNull();

    // The guided flow hands a fresh array with the same entries on every
    // render; that alone must not wipe the refusal.
    rerender(<CapabilityPicker {...props} entries={[...full]} />);
    expect(refusal()).not.toBeNull();

    rerender(<CapabilityPicker {...props} entries={capFixtureKeys('cap_a')} />);
    expect(refusal()).toBeNull();
  });

  it('still lets an agent already over the cap be opened and reduced', () => {
    const onChange = vi.fn();
    const over = [...capFixtureKeys('cap_a'), ...capFixtureKeys('cap_b'), ...capFixtureKeys('cap_c'), ...capFixtureKeys('cap_d')];
    render(<CappedHarness initial={over} onChange={onChange} />);
    expect(count()).toHaveTextContent('400 of 300 tool permissions selected');

    fireEvent.click(screen.getByTestId(`operation-checkbox-${capFixtureOpKey('cap_d', 0)}`));
    expect(onChange.mock.lastCall?.[0]).toHaveLength(399);

    fireEvent.click(screen.getByTestId('capability-checkbox-cap_c'));
    expect(onChange.mock.lastCall?.[0]).toHaveLength(299);
    expect(refusal()).toBeNull();
    expect(count()).toHaveTextContent('299 of 300 tool permissions selected');
  });
});
