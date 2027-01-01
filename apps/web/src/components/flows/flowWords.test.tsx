/** The flow pages say kinds, rights and lengths of time in the reader's language, not in the words of the code. */
import { i18n, loadLocale } from '@/lib/i18n';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowDetailDto } from '@breeze/shared';

const api = vi.hoisted(() => ({ startFlowRun: vi.fn(), validateFlowDraftDocument: vi.fn() }));
vi.mock('./api', async (orig) => ({ ...(await orig<object>()), ...api }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [] }))) }));

import { ActionError } from '@/lib/runAction';
import { formatDurationMs } from './flowRunFormat';
import { FlowOverviewTab } from './FlowOverviewTab';
import type { FlowRecord } from './flowRecordHeader';
import { FlowRunDialog } from './FlowRunDialog';
import { FlowStepList } from './FlowStepList';
import { FlowUsageMeter } from './FlowUsageMeter';
import { useFlowValidation } from './editor/useFlowValidation';

beforeEach(async () => {
  await loadLocale('de-DE');
  await act(async () => { await i18n.changeLanguage('de-DE'); });
});
afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

const step = (id: string, tool: string, input: Record<string, unknown> = {}) => ({ id, tool, input, approval: 'default' }) as never;

describe('the words of the flow pages', () => {
  it('a step says what it does; only a tool without words of its own keeps its name', () => {
    render(<FlowStepList steps={[step('a', 'create_alert', { severity: 'high' }), step('b', 'run_script'), step('c', 'query_devices')]} summaries={[]} />);
    expect(screen.getByTestId('flow-step-a-tool')).toHaveTextContent(i18n.t('flows:step.builtin.create_alert'));
    expect(screen.getByTestId('flow-step-b-tool')).toHaveTextContent(i18n.t('flows:flowEditor.form.actions.runScript'));
    expect(screen.getByTestId('flow-step-c-tool')).toHaveTextContent('query_devices');
    expect(screen.getByTestId('flow-step-builtin-a')).toHaveTextContent('Hoch');
    expect(screen.getByTestId('flow-step-builtin-a')).not.toHaveTextContent('high');
  });

  it('an input says its kind', () => {
    const inputs = (['string', 'number', 'boolean', 'uuid'] as const).map((type) => ({ name: `in_${type}`, type, required: false }));
    render(<FlowOverviewTab flow={{
      usage: null, preApprovedStepIds: [], validation: { valid: true, issues: [], steps: [] }, definition: { version: 1, trigger: { type: 'manual' }, inputs, steps: [] },
    } as unknown as FlowRecord} />);
    const kinds = screen.getAllByRole('row').map((row) => row.querySelectorAll('td')[1]!.textContent);
    expect(kinds).toEqual(['Freitext', 'Nummer', 'Ja oder Nein', 'Kennung']);
  });

  it('the month of the run counts is a month, and the counts have the separators of the language', () => {
    render(<FlowUsageMeter usage={{ periodKey: '2026-10', flowRuns: 1234, flowCap: 10_000, ownerRuns: 1, ownerCap: 2 }} />);
    expect(screen.getByTestId('flow-usage-period')).toHaveTextContent('Oktober 2026 (UTC)');
    expect(screen.getByTestId('flow-usage-flow')).toHaveTextContent('1.234');
  });

  it('a length of time has the units of the language', () => {
    expect(formatDurationMs(185_000)).toBe('3 Min. 05 Sek.');
    expect(formatDurationMs(7_800_000)).toBe('2h 10 Min.');
  });

  it('a missing right is named, not given as its code', async () => {
    api.startFlowRun.mockRejectedValueOnce(new ActionError('x', 403, undefined, { error: 'permission_missing', permissions: ['scripts.execute', 'devices:read'] }));
    const flow = { id: 'f1', name: 'Nightly', ownerScope: 'organization', orgId: 'org-1', partnerId: null, definition: { version: 1, inputs: [], steps: [] } };
    render(<FlowRunDialog open flow={flow as unknown as FlowDetailDto} onClose={vi.fn()} />);
    await userEvent.setup().click(screen.getByTestId('flow-run-submit'));
    const line = await screen.findByTestId('flow-run-permission-missing');
    expect(line).toHaveTextContent('Skripte: Ausführen');
    expect(line).not.toHaveTextContent(/scripts|devices:read/);
  });

  it('a check of the document that got no reason from the server says so in the language', async () => {
    const Probe = ({ doc }: { doc: unknown }) => <p data-testid="error">{String((useFlowValidation as unknown as (...a: unknown[]) => { error: string | null })(doc, {}).error)}</p>;
    api.validateFlowDraftDocument.mockRejectedValueOnce(new ActionError('Request failed (500)', 500, undefined, null));
    render(<Probe doc={{ a: 1 }} />);
    await waitFor(() => expect(screen.getByTestId('error')).not.toHaveTextContent('null'), { timeout: 3000 });
    expect(screen.getByTestId('error')).toHaveTextContent('Der Server hat keinen Grund genannt');
  });
});
