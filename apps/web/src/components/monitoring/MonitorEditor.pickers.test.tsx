import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { entityChoices, pickedEntity } from '../configurationPolicies/featureTabs/entityPickerTestUtils';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: 'org-1', partnerId: null } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const id = (kind: string, n: number) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SCRIPT = id('a', 120);
const SOFTWARE = id('b', 120);
const AGENT = id('c', 1);

const MONITOR = {
  id: 'm1', name: 'Disk full', description: '', kind: 'disk', enabled: true,
  condition: { operator: 'gt', value: 90, durationMinutes: 5 }, severity: 'high',
  cooldownMinutes: 5, autoResolve: false,
  responses: [{ type: 'run_script', scriptId: SCRIPT }, { type: 'deploy_software', catalogId: SOFTWARE }],
  deliveryMode: 'inherit', deliveryChannelIds: [], escalationPolicyId: null, recurrenceThreshold: null,
  recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true, aiAgentId: AGENT,
  orgId: 'org-1', partnerId: null, attachments: [],
};

/** 120 rows, 50 per answer by default and at most 100, as the API pages them. */
function pageOf(url: string, kind: string, label: string) {
  const query = new URL(url, 'http://x').searchParams;
  const limit = Math.min(100, Number(query.get('limit') ?? 50));
  const page = Number(query.get('page') ?? 1);
  const all = Array.from({ length: 120 }, (_, i) => ({ id: id(kind, i + 1), name: `${label} ${i + 1}` }));
  return json({ data: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: 120 } });
}

type Answers = Partial<Record<'scripts' | 'software' | 'agents', (url: string) => Response>>;
let answers: Answers;
let patched: Record<string, unknown> | null;

beforeEach(() => {
  answers = {};
  patched = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input === '/monitor-definitions/m1' && init?.method === 'PATCH') {
      patched = JSON.parse(init.body as string);
      return json({ data: { id: 'm1' } });
    }
    if (input === '/monitor-definitions/m1') return json({ data: MONITOR });
    if (input.startsWith('/scripts')) return (answers.scripts ?? ((url) => pageOf(url, 'a', 'Script')))(input);
    if (input.startsWith('/software/catalog')) return (answers.software ?? ((url) => pageOf(url, 'b', 'Title')))(input);
    if (input.startsWith('/ai/agents')) return (answers.agents ?? (() => json({ data: [{ id: AGENT, name: 'Triage bot' }] })))(input);
    return json({ data: [] });
  });
});

const scriptSelect = () => document.getElementById('action-0-script')!;
const softwareSelect = () => document.getElementById('action-1-catalog') as HTMLSelectElement;
const agentSelect = () => screen.getByTestId('monitor-editor-ai-agent') as HTMLSelectElement;
const shown = (select: HTMLSelectElement) => select.selectedOptions[0]?.textContent;

async function open() {
  render(<MonitorEditor monitorId="m1" />);
  await screen.findByTestId('monitor-editor-name');
}
async function save() {
  fireEvent.change(screen.getByTestId('monitor-editor-name'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByTestId('monitor-editor-save'));
  await waitFor(() => expect(patched).not.toBeNull());
}

describe('MonitorEditor pickers (#14905)', () => {
  it('offers the second page of scripts and of software, and names what is stored', async () => {
    await open();
    await waitFor(() => expect(pickedEntity(scriptSelect())).toBe('Script 120'));
    await waitFor(() => expect(shown(softwareSelect())).toBe('Title 120'));
    await waitFor(() => expect(shown(agentSelect())).toBe('Triage bot'));
    expect(entityChoices(scriptSelect())).toHaveLength(120);
    expect(softwareSelect().options).toHaveLength(121);
  });

  it('keeps showing the id of values that are in no list, and saves them unchanged', async () => {
    answers = { scripts: () => json({ data: [] }), software: () => json({ data: [] }), agents: () => json({ data: [] }) };
    await open();
    await waitFor(() => expect(pickedEntity(scriptSelect())).toBe(SCRIPT));
    expect(shown(softwareSelect())).toBe(SOFTWARE);
    expect(shown(agentSelect())).toBe(AGENT);
    await save();
    expect(patched).toMatchObject({ aiAgentId: AGENT, responses: MONITOR.responses });
  });

  it.each([
    ['scripts', 'monitor-editor-scripts', () => pickedEntity(scriptSelect()), SCRIPT, 'Script 120'],
    ['software', 'monitor-editor-software', () => shown(softwareSelect()), SOFTWARE, 'Title 120'],
    ['agents', 'monitor-editor-ai-agents', () => shown(agentSelect()), AGENT, 'Triage bot'],
  ] as const)('a failed read of %s is said at the field, with Retry', async (key, testId, label, stored, name) => {
    answers = { [key]: () => json({ error: 'x' }, 500) };
    await open();
    expect(await screen.findByTestId(`${testId}-failed`)).toHaveAttribute('role', 'alert');
    expect(label()).toBe(stored);

    answers = {};
    fireEvent.click(screen.getByTestId(`${testId}-retry`));
    await waitFor(() => expect(label()).toBe(name));
    expect(screen.queryByTestId(`${testId}-failed`)).toBeNull();
  });

  it('says which script parameter is missing, and saves an unticked required box as "no"', async () => {
    const parameters = [{ name: 'days', type: 'number', required: true }, { name: 'force', type: 'boolean', required: true }];
    answers = { scripts: () => json({ data: [{ id: SCRIPT, name: 'Clean up', parameters }], pagination: { page: 1, limit: 100, total: 1 } }) };
    await open();
    expect(await screen.findByTestId('action-0-parameters-problem')).toHaveTextContent('days');
    fireEvent.change(screen.getByLabelText(/^days/), { target: { value: '7' } });
    await waitFor(() => expect(screen.queryByTestId('action-0-parameters-problem')).toBeNull());
    await save();
    expect((patched!.responses as unknown[])[0]).toMatchObject({ scriptId: SCRIPT, parameters: { days: 7, force: false } });
  });

  it('a second page that fails is a failed read, not a short list', async () => {
    answers = { software: (url) => (url.includes('page=2') ? json({}, 500) : pageOf(url, 'b', 'Title')) };
    await open();
    expect(await screen.findByTestId('monitor-editor-software-failed')).toBeInTheDocument();
  });

  it('says so when the walk stops at its upper bound', async () => {
    const endless = (url: string) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page'));
      return json({ data: Array.from({ length: 100 }, (_, i) => ({ id: `r${page}-${i}`, name: 'Row' })) });
    };
    answers = { scripts: endless };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await open();
    expect(await screen.findByTestId('monitor-editor-scripts-truncated')).toHaveTextContent('5000');
  });
});
