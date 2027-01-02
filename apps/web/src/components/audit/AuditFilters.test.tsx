import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import AuditFilters from './AuditFilters';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
let granted: string[] = [];
let permissionsKnown = true;
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: permissionsKnown ? [] : undefined, can: (resource: string, action: string) => granted.includes(`${resource}:${action}`) }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const people = [
  { id: 'u1', name: 'Dana Reed', email: 'dana@example.com' },
  { id: 'u2', name: 'Sam Lee', email: 'sam@example.com' },
  { id: 'u3', name: 'Sam Lee', email: 'sam.lee@example.com' },
];

beforeEach(() => {
  granted = ['users:read'];
  permissionsKnown = true;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => answer(200, { data: [] }));
});

describe('AuditFilters (#9672)', () => {
  it('offers real code prefixes (script, device, agent.command) as action options', () => {
    render(<AuditFilters />);
    expect(screen.getByTestId('audit-action-option-script')).toBeTruthy();
    expect(screen.getByTestId('audit-action-option-script').closest('.print\\:hidden')).not.toBeNull();
    expect(screen.getByTestId('audit-action-option-device')).toBeTruthy();
    expect(screen.getByTestId('audit-action-option-agent.command')).toBeTruthy();
    expect(screen.queryByTestId('audit-action-option-dataset')).toBeNull();
  });

  // A grid without columns of its own is as wide as its longest name: on a phone the chosen person ran out of the card.
  it('gives its parts a column of the card on a phone', () => {
    render(<AuditFilters />);
    for (const part of [screen.getByTestId('audit-date-preset-7d'), screen.getByTestId('audit-action-option-script')]) {
      expect(part.closest('.grid.gap-6')).toHaveClass('grid-cols-1', 'lg:grid-cols-2');
    }
  });

  it('names the actions and the resources in the language of the page, and sends the stored value', async () => {
    await applyLocale('de-DE');
    try {
      const onApply = vi.fn();
      render(<AuditFilters onApply={onApply} />);
      expect(screen.getByTestId('audit-action-option-agent.command')).toHaveTextContent('Agent-Befehl');
      const group = screen.getByTestId('audit-resource-option-device_group');
      expect(group).toHaveTextContent('Gerätegruppe');
      fireEvent.click(group.querySelector('input')!);
      fireEvent.click(screen.getByRole('button', { name: 'Filter anwenden' }));
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ resources: ['device_group'] }));
    } finally {
      await applyLocale('en');
    }
  });

  it('applies the selected prefix as the action filter', () => {
    const onApply = vi.fn();
    render(<AuditFilters onApply={onApply} />);
    fireEvent.click(screen.getByTestId('audit-action-option-script').querySelector('input')!);
    fireEvent.click(screen.getByRole('button', { name: /apply filters/i }));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ actions: ['script'] }));
  });

  it('offers each result in words, "Sent" for a dispatched one, and applies the ticked ones', () => {
    const onApply = vi.fn();
    render(<AuditFilters onApply={onApply} />);
    expect(screen.getByTestId('audit-result-option-dispatched')).toHaveTextContent('Sent');
    fireEvent.click(screen.getByTestId('audit-result-option-failure').querySelector('input')!);
    fireEvent.click(screen.getByRole('button', { name: /apply filters/i }));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ results: ['failure'] }));
  });

  it('Clear All empties the custom dates instead of restoring stale ones', () => {
    render(<AuditFilters />);
    fireEvent.click(screen.getByRole('button', { name: /^custom$/i }));
    const dates = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'));
    fireEvent.change(dates()[0], { target: { value: '2026-10-01' } });
    fireEvent.change(dates()[1], { target: { value: '2026-10-05' } });
    fireEvent.click(screen.getByRole('button', { name: /clear all/i }));
    fireEvent.click(screen.getByRole('button', { name: /^custom$/i }));
    expect(dates().map((d) => d.value)).toEqual(['', '']);
  });

  // #9941: the panel unmounts on Apply, so reopening must reflect what is applied.
  it('reopens showing the applied custom range and selections, not the defaults', () => {
    render(
      <AuditFilters
        initialFilters={{
          datePreset: 'custom',
          startDate: '2026-10-01',
          endDate: '2026-10-05',
          actions: ['script'],
          resources: ['device'],
          search: 'disk',
        }}
      />
    );
    const dates = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'));
    expect(dates.map((d) => d.value)).toEqual(['2026-10-01', '2026-10-05']);
    expect(screen.getByTestId('audit-date-preset-custom').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('audit-date-preset-7d').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('audit-action-option-script').querySelector('input')!.checked).toBe(true);
    expect(screen.getByTestId('audit-resource-option-device').querySelector('input')!.checked).toBe(true);
    expect(screen.getByTestId<HTMLInputElement>('audit-details-search').value).toBe('disk');
  });

  it('re-applying a reopened panel unchanged keeps the same filters', () => {
    const onApply = vi.fn();
    const applied = {
      datePreset: 'custom' as const,
      startDate: '2026-10-01',
      endDate: '2026-10-05',
      userId: undefined,
      userEmail: undefined,
      actions: ['script'],
      resources: [],
      results: ['denied' as const],
      search: '',
    };
    render(<AuditFilters initialFilters={applied} onApply={onApply} />);
    fireEvent.click(screen.getByRole('button', { name: /apply filters/i }));
    expect(onApply).toHaveBeenCalledWith(applied);
  });

  const applied = { datePreset: '7d' as const, userId: 'u1', userEmail: 'dana@example.com', actions: [], resources: [], search: '' };
  const applyFilters = () => fireEvent.click(screen.getByRole('button', { name: /apply filters/i }));
  const field = () => screen.getByTestId('audit-user-filter-trigger');

  it('keeps and shows the applied user while the users list has not loaded', () => {
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const onApply = vi.fn();
    render(<AuditFilters initialFilters={applied} onApply={onApply} />);
    expect(field()).toHaveTextContent('dana@example.com');
    applyFilters();
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', userEmail: 'dana@example.com' }));
  });

  describe('the user', () => {
    const open = async (props: Partial<Parameters<typeof AuditFilters>[0]> = {}) => {
      fetchMock.mockImplementation(async () => answer(200, { data: people }));
      const onApply = vi.fn();
      render(<AuditFilters onApply={onApply} {...props} />);
      await userEvent.click(field());
      await screen.findByRole('option', { name: /dana@example.com/ });
      return { onApply };
    };
    const type = async (text: string) => {
      const { onApply } = await open();
      await userEvent.type(screen.getByPlaceholderText('Search users'), text);
      return { onApply };
    };

    it('is reached with Tab and picked with arrow keys and Enter', async () => {
      fetchMock.mockImplementation(async () => answer(200, { data: people }));
      const onApply = vi.fn();
      render(<AuditFilters onApply={onApply} />);
      for (let i = 0; i < 10 && document.activeElement !== field(); i++) await userEvent.tab();
      expect(field()).toHaveFocus();
      await userEvent.keyboard('{Enter}');
      await screen.findByRole('option', { name: /dana@example.com/ });
      await userEvent.keyboard('sam{ArrowDown}');
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('sam.lee@example.com');
      await userEvent.keyboard('{Enter}');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(field()).toHaveFocus();
      expect(field()).toHaveAccessibleName('User: Sam Lee (sam.lee@example.com)');
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u3', userEmail: 'sam.lee@example.com' }));
    });

    it('is picked with the mouse, although another has the same name', async () => {
      const { onApply } = await type('sam');
      await userEvent.click(screen.getByText(/sam\.lee@example\.com/));
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u3', userEmail: 'sam.lee@example.com' }));
    });

    it('has the email on a line of its own in the list, which is never cut, so that one name for two people is no riddle', async () => {
      await type('sam');
      const lines = screen.getAllByRole('option').slice(0, 2).map((option) => [...option.querySelectorAll('button > span')]);
      expect(lines.map((spans) => spans.map((span) => span.textContent))).toEqual([['Sam Lee', 'sam@example.com'], ['Sam Lee', 'sam.lee@example.com']]);
      for (const span of lines.flat()) {
        expect(span).toHaveClass('block', 'wrap-anywhere');
        expect(span).not.toHaveClass('truncate');
      }
      // No reaching into the list from outside.
      expect(screen.getByRole('group', { name: 'User' }).className).toBe('');
    });

    it('stays as it was when Escape closes the list', async () => {
      const { onApply } = await open({ initialFilters: applied });
      await userEvent.keyboard('{ArrowDown}{ArrowDown}{Escape}');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(field()).toHaveFocus();
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
    });

    it('is taken out again with "All users"', async () => {
      const { onApply } = await open({ initialFilters: applied });
      await userEvent.click(within(screen.getByRole('listbox')).getByText('All users'));
      expect(field()).toHaveTextContent('All users');
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined, userEmail: undefined }));
    });

    it('that is applied stays when the list is opened and Enter pressed', async () => {
      const { onApply } = await open({ initialFilters: applied });
      expect(screen.getByRole('option', { selected: true })).toHaveTextContent('Dana Reed');
      await userEvent.keyboard('{Enter}');
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
    });

    it('typed in full is the first in the list, before others whose name or email holds the same letters', async () => {
      people.unshift({ id: 'u0', name: 'Adana Reed', email: 'x.sam@example.com' });
      try {
        const { onApply } = await type('sam@example.com{Enter}');
        applyFilters();
        expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u2' }));
      } finally {
        people.shift();
      }
    });

    it('that nobody has is said in the list, and Enter keeps what was typed instead of taking everyone', async () => {
      const { onApply } = await type('Nobody');
      expect(screen.getByTestId('audit-user-filter-note')).toHaveTextContent('No users found');
      // It says what it does: a bare "Nobody" would look like a person who can be picked.
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Keep the text “Nobody”', 'All users']);
      expect(field()).toHaveTextContent(/^Nobody$/);
      await userEvent.keyboard('{Enter}');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(field()).toHaveTextContent(/^Nobody$/);
      expect(field()).toHaveAccessibleName('User: Nobody');
      applyFilters();
      expect(screen.getByRole('alert')).toHaveTextContent('Pick the user from the list. The filter is not applied.');
      expect(onApply).not.toHaveBeenCalled();
    });

    it('typed in full and entered while the list is still read is found once it is there', async () => {
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const onApply = vi.fn();
      render(<AuditFilters onApply={onApply} />);
      await userEvent.click(field());
      await userEvent.type(screen.getByPlaceholderText('Search users'), 'sam@example.com{Enter}');
      expect(field()).toHaveTextContent('sam@example.com');
      await act(async () => finish(answer(200, { data: people })));
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u2' }));
    });

    it('"Clear All" from the keyboard empties the open list too', async () => {
      await type('Dana');
      const clearAll = screen.getByRole('button', { name: /clear all/i });
      clearAll.focus();
      await userEvent.keyboard('{Enter}');
      expect(screen.queryByPlaceholderText('Search users')).toBeNull();
      expect(field()).toHaveTextContent('All users');
    });

    it.each(['Dan', 'Nobody', 'Sam Lee'])('typed so that it names no single one ("%s") is said under the field, and nothing is applied', async (text) => {
      const { onApply } = await type(text);
      expect(screen.queryByRole('alert')).toBeNull();
      // A press beside the list closes it. What was typed stays in the field.
      fireEvent.mouseDown(document.body);
      expect(field()).toHaveTextContent(text);
      applyFilters();
      const message = screen.getByRole('alert');
      expect(message).toHaveTextContent('Pick the user from the list. The filter is not applied.');
      expect(screen.getByRole('group', { name: 'User' })).toHaveAttribute('aria-describedby', message.id);
      expect(onApply).not.toHaveBeenCalled();

      await userEvent.click(field());
      await userEvent.click(within(screen.getByRole('listbox')).getByText('All users'));
      expect(screen.queryByRole('alert')).toBeNull();
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
    });

    it('typed with a mistake can be corrected: Tab closes the list, and opening it again shows the text', async () => {
      await type('dana@exampel.test');
      await userEvent.tab();
      expect(screen.queryByRole('listbox')).toBeNull();
      await userEvent.click(field());
      expect(screen.getByPlaceholderText('Search users')).toHaveValue('dana@exampel.test');
    });

    it.each([['dana reed', 'u1'], [' SAM@example.com ', 'u2']])('typed as exactly one name or email ("%s") is that one', async (text, id) => {
      const { onApply } = await type(text);
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: id }));
    });
  });

  describe('when the users cannot be read', () => {
    it.each([
      ['an error of the server', async () => answer(500, { error: 'boom' })],
      ['no connection', async () => { throw new TypeError('Failed to fetch'); }],
      ['an answer without a list', async () => answer(200, { data: null })],
    ])('says so after %s, not "No users found", and Retry reads them', async (_what, failure) => {
      fetchMock.mockImplementationOnce(failure as () => Promise<Response>);
      render(<AuditFilters />);
      expect(await screen.findByTestId('audit-users-failed')).toHaveTextContent('The users could not be loaded.');
      await userEvent.click(field());
      expect(screen.getByTestId('audit-user-filter-note')).toHaveTextContent('The users could not be loaded.');
      expect(screen.queryByText('No users found')).toBeNull();

      fetchMock.mockImplementation(async () => answer(200, { data: people }));
      await userEvent.click(screen.getByTestId('audit-user-filter-retry'));
      expect(await screen.findByRole('option', { name: /dana@example.com/ })).toBeInTheDocument();
      expect(screen.queryByTestId('audit-users-failed')).toBeNull();
    });

    it('Retry under the field reads them too, and the applied user stays', async () => {
      fetchMock.mockImplementationOnce(async () => answer(500, {}));
      const onApply = vi.fn();
      render(<AuditFilters initialFilters={applied} onApply={onApply} />);
      fetchMock.mockImplementation(async () => answer(200, { data: people }));
      await userEvent.click(await screen.findByTestId('audit-users-retry'));
      await waitFor(() => expect(field()).toHaveTextContent('Dana Reed'));
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
    });

    it('asks for them while the permissions are not known yet', async () => {
      granted = [];
      permissionsKnown = false;
      fetchMock.mockImplementation(async () => answer(200, { data: people }));
      render(<AuditFilters />);
      await userEvent.click(field());
      expect(await screen.findByRole('option', { name: /dana@example.com/ })).toBeInTheDocument();
    });

    it.each([
      ['does not have the permission', () => { granted = []; }, 0],
      ['is refused by the server', () => { fetchMock.mockImplementation(async () => answer(403, { error: 'no' })); }, 1],
    ])('a person who %s is offered no list, and can still take the applied user out', async (_who, arrange, reads) => {
      arrange();
      const onApply = vi.fn();
      render(<AuditFilters initialFilters={applied} onApply={onApply} />);
      expect(await screen.findByTestId('audit-users-denied')).toHaveTextContent('You do not have access to the list of users.');
      expect(screen.queryByTestId('audit-user-filter')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(reads);
      const chip = screen.getByTestId('audit-user-filter-chip');
      expect(chip).toHaveTextContent('dana@example.com');
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      applyFilters();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
    });
  });

  it('opens with the defaults when no filters are applied', () => {
    render(<AuditFilters initialFilters={null} />);
    expect(screen.getByTestId('audit-date-preset-any').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelectorAll('input[type="date"]').length).toBe(0);
  });
});
