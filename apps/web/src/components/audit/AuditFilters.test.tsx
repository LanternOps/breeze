import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditFilters from './AuditFilters';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) }),
}));

describe('AuditFilters (#9672)', () => {
  it('offers real code prefixes (script, device, agent.command) as action options', () => {
    render(<AuditFilters />);
    expect(screen.getByTestId('audit-action-option-script')).toBeTruthy();
    expect(screen.getByTestId('audit-action-option-device')).toBeTruthy();
    expect(screen.getByTestId('audit-action-option-agent.command')).toBeTruthy();
    expect(screen.queryByTestId('audit-action-option-dataset')).toBeNull();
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

  it('keeps and shows the applied user while the users list has not loaded', () => {
    vi.mocked(fetchWithAuth).mockReturnValueOnce(new Promise(() => {}));
    const onApply = vi.fn();
    render(
      <AuditFilters
        initialFilters={{ datePreset: '7d', userId: 'u1', userEmail: 'dana@example.com', actions: [], resources: [], search: '' }}
        onApply={onApply}
      />
    );
    expect(screen.getByTestId('audit-user-filter-chip').textContent).toContain('dana@example.com');
    fireEvent.click(screen.getByRole('button', { name: /apply filters/i }));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', userEmail: 'dana@example.com' }));
  });

  describe('a typed user', () => {
    const people = [
      { id: 'u1', name: 'Dana Reed', email: 'dana@example.com' },
      { id: 'u2', name: 'Sam Lee', email: 'sam@example.com' },
      { id: 'u3', name: 'Sam Lee', email: 'sam.lee@example.com' },
    ];
    const type = async (text: string) => {
      vi.mocked(fetchWithAuth).mockResolvedValueOnce({ ok: true, json: async () => ({ data: people }) } as Response);
      const onApply = vi.fn();
      render(<AuditFilters onApply={onApply} />);
      const field = screen.getByPlaceholderText('Search users');
      fireEvent.focus(field);
      await screen.findByText('dana@example.com');
      fireEvent.change(field, { target: { value: text } });
      const apply = () => fireEvent.click(screen.getByRole('button', { name: /apply filters/i }));
      return { onApply, field, apply };
    };

    it.each(['Dan', 'Nobody', 'Sam Lee'])('that names no single user ("%s") is said under the field, and nothing is applied', async (text) => {
      const { onApply, field, apply } = await type(text);
      expect(screen.queryByRole('alert')).toBeNull();
      apply();
      const message = screen.getByRole('alert');
      expect(message).toHaveTextContent('Pick the user from the list. The filter is not applied.');
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(field).toHaveAttribute('aria-describedby', message.id);
      expect(onApply).not.toHaveBeenCalled();

      fireEvent.change(field, { target: { value: '' } });
      expect(screen.queryByRole('alert')).toBeNull();
      apply();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
    });

    it.each([['dana reed', 'u1'], [' SAM@example.com ', 'u2']])('that is exactly one name or email ("%s") is that user', async (text, id) => {
      const { onApply, apply } = await type(text);
      apply();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: id }));
    });

    it('picked from the list is applied although another has the same name', async () => {
      const { onApply, apply } = await type('sam');
      fireEvent.mouseDown(screen.getByText('sam.lee@example.com'));
      apply();
      expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u3', userEmail: 'sam.lee@example.com' }));
    });
  });

  it('opens with the defaults when no filters are applied', () => {
    render(<AuditFilters initialFilters={null} />);
    expect(screen.getByTestId('audit-date-preset-any').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelectorAll('input[type="date"]').length).toBe(0);
  });
});
