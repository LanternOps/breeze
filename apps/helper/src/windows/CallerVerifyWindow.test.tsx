// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallerVerifyWindow } from './CallerVerifyWindow';
import { messages } from './callerVerifyMessages';

const req = {
  verificationId: '11111111-1111-4111-8111-111111111111',
  username: 'alex',
  technicianName: 'Sam',
  orgName: 'Acme',
  actionLabel: 'reset the password',
  targetLabel: 'alex@example.com',
  reverseCode: '7319',
  choices: ['42', '17', '86'],
  timeoutMs: 30000,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('CallerVerifyWindow', () => {
  it('shows exact action/target, three choices, reverse code and safety copy; double click submits once', () => {
    const send = vi.fn().mockResolvedValue(undefined);
    render(
      <CallerVerifyWindow
        req={req}
        deadlineMs={Date.now() + 30000}
        branding={{ partnerName: 'Northwind', logoUrl: null }}
        locale="en"
        onDecision={send}
      />,
    );
    expect(screen.getByText('7319')).toBeTruthy();
    expect(screen.getByText(/reset the password for alex@example.com/)).toBeTruthy();
    expect(screen.getByText(/number you already have/)).toBeTruthy();
    expect(screen.getByText('Northwind')).toBeTruthy();
    for (const c of req.choices) {
      expect(screen.getByRole('button', { name: c })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: '42' }));
    fireEvent.click(screen.getByRole('button', { name: '42' }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('42');
  });

  it('falls back to Breeze text without branding and renders only https logos', () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = render(
      <CallerVerifyWindow req={req} deadlineMs={Date.now() + 30000} branding={null} locale="en" onDecision={send} />,
    );
    expect(screen.getByText('Breeze')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    rerender(
      <CallerVerifyWindow
        req={req}
        deadlineMs={Date.now() + 30000}
        branding={{ partnerName: 'N', logoUrl: 'http://example.com/l.png' }}
        locale="en"
        onDecision={send}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    rerender(
      <CallerVerifyWindow
        req={req}
        deadlineMs={Date.now() + 30000}
        branding={{ partnerName: 'N', logoUrl: 'https://example.com/l.png' }}
        locale="en"
        onDecision={send}
      />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.com/l.png');
  });

  it('shows the resolved logo (synced bytes as blob:, else https), never any other scheme (W04)', () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const branding = { partnerName: 'N', logoUrl: 'https://example.com/l.png', logoSha256: 'a'.repeat(64) };
    const at = (logo: { src: string; kind: 'blob' | 'https' } | null) => (
      <CallerVerifyWindow
        req={req}
        deadlineMs={Date.now() + 30000}
        branding={branding}
        logo={logo}
        locale="en"
        onDecision={send}
      />
    );
    const { container, rerender } = render(at({ src: 'blob:assist/1', kind: 'blob' }));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:assist/1');
    rerender(at({ src: 'https://example.com/l.png', kind: 'https' }));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.com/l.png');
    for (const src of ['data:image/png;base64,AAAA', 'javascript:alert(1)', 'http://example.com/l.png', 'blob-ish']) {
      rerender(at({ src, kind: 'blob' }));
      expect(container.querySelector('img'), src).toBeNull();
    }
    // Resolved to nothing: no logo at all, even though branding has a URL.
    rerender(at(null));
    expect(container.querySelector('img')).toBeNull();
  });

  it('timeout never chooses a number and fires once', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue(undefined);
    render(
      <CallerVerifyWindow req={req} deadlineMs={Date.now() + 1000} branding={null} locale="en" onDecision={send} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(1001);
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('timeout');
  });

  it('counts down from the Rust-clamped deadline, not timeoutMs, for a late request (#8668)', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue(undefined);
    const late = { ...req, timeoutMs: 120000, deadlineAt: new Date(Date.now() + 5000).toISOString() };
    render(
      <CallerVerifyWindow req={late} deadlineMs={Date.now() + 10000} branding={null} locale="en" onDecision={send} />,
    );
    expect(screen.getByText(/^10 /)).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(10001);
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('timeout');
  });

  it('does not restart the deadline when it re-renders', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue(undefined);
    const deadline = Date.now() + 2000;
    const { rerender } = render(
      <CallerVerifyWindow req={req} deadlineMs={deadline} branding={null} locale="en" onDecision={send} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    rerender(
      <CallerVerifyWindow req={req} deadlineMs={deadline} branding={{ partnerName: 'X', logoUrl: null }} locale="en" onDecision={send} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(send).toHaveBeenCalledWith('timeout');
  });

  it('not-me is explicit and a failed send stays visible and retryable', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    render(
      <CallerVerifyWindow req={req} deadlineMs={Date.now() + 30000} branding={null} locale="en" onDecision={send} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'This is not me' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not send');
    expect(send).toHaveBeenCalledWith('not_me');
    fireEvent.click(screen.getByRole('button', { name: 'This is not me' }));
    await act(async () => {});
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('renders request text as plain text, never HTML', () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <CallerVerifyWindow
        req={{ ...req, actionLabel: '<img src=x onerror=alert(1)>' }}
        deadlineMs={Date.now() + 30000}
        branding={null}
        locale="en"
        onDecision={send}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText(/<img src=x onerror=alert\(1\)>/)).toBeTruthy();
  });

  it('uses the translated card for non-English locales', () => {
    const send = vi.fn().mockResolvedValue(undefined);
    render(
      <CallerVerifyWindow req={req} deadlineMs={Date.now() + 30000} branding={null} locale="de-DE" onDecision={send} />,
    );
    expect(screen.getByRole('button', { name: messages['de-DE']!.notMe })).toBeTruthy();
  });
});

describe('CallerVerifyWindow for the keyboard and a screen reader', () => {
  afterEach(() => vi.restoreAllMocks());
  const show = () =>
    render(
      <CallerVerifyWindow
        req={req}
        deadlineMs={Date.now() + 30000}
        branding={{ partnerName: 'Northwind', logoUrl: null }}
        locale="en"
        onDecision={vi.fn().mockResolvedValue(undefined)}
      />,
    );

  it('is described by who asks, what for, and what to do when unsure', () => {
    show();
    const card = screen.getByRole('alertdialog');
    expect(card).toHaveAccessibleName('Caller verification');
    expect(card).toHaveAccessibleDescription(
      /^Northwind Sam from Acme is on the phone with you and wants to reset the password for alex@example\.com Only tap a number/,
    );
  });

  it('takes the focus on itself, never on an answer, and only when its window has the focus', () => {
    const has = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    show();
    expect(document.activeElement).toBe(document.body);
    has.mockReturnValue(true);
    fireEvent.focus(window);
    expect(document.activeElement).toBe(screen.getByRole('alertdialog'));
    // A countdown tick does not pull the focus back from a chosen button.
    const notMe = screen.getByRole('button', { name: 'This is not me' });
    notMe.focus();
    fireEvent.focus(window);
    expect(document.activeElement).toBe(notMe);
  });
});

describe('callerVerifyMessages', () => {
  it('ships eight translated cards', () => {
    expect(Object.keys(messages).sort()).toEqual(['de-DE', 'en', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR']);
    for (const [locale, copy] of Object.entries(messages)) {
      expect(Object.keys(copy).sort()).toEqual(Object.keys(messages.en!).sort());
      if (locale !== 'en') {
        expect(copy.safety('Sam', 'Northwind')).not.toBe(messages.en!.safety('Sam', 'Northwind'));
        expect(copy.title).not.toBe(messages.en!.title);
      }
    }
  });
});
