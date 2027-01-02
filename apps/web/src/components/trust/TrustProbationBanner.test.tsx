import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { showToast } from '@/components/shared/Toast';
import { fetchWithAuth } from '@/stores/auth';
import { TRUST_DENIED_EVENT, type TrustDenial } from '@/lib/trustProbation';
import TrustProbationBanner from './TrustProbationBanner';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const status = {
  trustState: 'probation',
  checklist: {
    ageOk: true,
    emailVerified: true,
    cardSettled: false,
  },
  reviewRequestedAt: null,
  meetingUrl: 'https://meet.example.test/trust',
};

function response(body: unknown, statusCode = 200): Response {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { 'Content-Type': 'application/json' },
  });
}

function deny(overrides: Partial<TrustDenial> = {}): TrustDenial {
  return {
    error: 'TRUST_PROBATION',
    capability: 'remote_control',
    reason: 'probation_default_deny',
    reviewRequested: false,
    meetingUrl: null,
    ...overrides,
  };
}

function dispatch(detail: TrustDenial): CustomEvent<TrustDenial> {
  const event = new CustomEvent(TRUST_DENIED_EVENT, { detail, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
});

describe('TrustProbationBanner', () => {
  it('renders denial-specific copy, checklist ticks, and the meeting link', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response(status));
    render(<TrustProbationBanner />);

    dispatch(deny({ capability: 'device_execute' }));

    expect(await screen.findByText('Verification pending')).toBeInTheDocument();
    expect(screen.getByText('Script execution is temporarily unavailable.')).toBeInTheDocument();
    expect(screen.getByText(/Remote control and script execution unlock/)).toBeInTheDocument();
    const checklist = await screen.findByRole('list', { name: 'Verification checklist' });
    expect(within(checklist).getByText('24 hours since signup').parentElement).toHaveTextContent('complete');
    expect(within(checklist).getByText('Card payment settled').parentElement).toHaveTextContent('pending');
    expect(screen.getByRole('link', { name: 'Book a call' })).toHaveAttribute(
      'href',
      status.meetingUrl,
    );
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/partner/trust');
  });

  it('renders the restricted title', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response({ ...status, trustState: 'restricted' }));
    render(<TrustProbationBanner />);
    dispatch(deny({ error: 'TRUST_RESTRICTED', capability: 'installer_distribute' }));

    expect(await screen.findByText('Account restricted')).toBeInTheDocument();
    expect(screen.getByText('Installer distribution is temporarily unavailable.')).toBeInTheDocument();
  });

  it('gives a restricted partner neutral review copy, not the probation unlock path or checklist', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response({ ...status, trustState: 'restricted' }));
    render(<TrustProbationBanner />);
    dispatch(deny({ error: 'TRUST_RESTRICTED', capability: 'remote_control', reason: 'restricted' }));

    expect(await screen.findByText(/Your account is under review/)).toBeInTheDocument();
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.queryByText(/unlock after your first card payment/)).toBeNull();
    expect(screen.queryByLabelText('Verification checklist')).toBeNull();
    expect(screen.getByRole('button', { name: 'Request review' })).toBeInTheDocument();
  });

  it('requests a review through runAction and flips the button after success', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(response(status))
      .mockResolvedValueOnce(response({ requested: true }));
    render(<TrustProbationBanner />);
    dispatch(deny());

    fireEvent.click(await screen.findByRole('button', { name: 'Request review' }));

    expect(await screen.findByRole('button', { name: 'Review requested' })).toBeDisabled();
    expect(fetchWithAuthMock).toHaveBeenLastCalledWith('/partner/trust/request-review', { method: 'POST' });
  });

  it('treats a 429 as an already-requested review', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(response(status))
      .mockResolvedValueOnce(response({ error: 'trust review was requested within the last 24 hours' }, 429));
    render(<TrustProbationBanner />);
    dispatch(deny());

    fireEvent.click(await screen.findByRole('button', { name: 'Request review' }));

    expect(await screen.findByRole('button', { name: 'Review requested' })).toBeDisabled();
  });

  it('dismisses and re-shows on the next denial', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(response(status))
      .mockResolvedValueOnce(response(status));
    render(<TrustProbationBanner />);
    dispatch(deny());

    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss verification notice' }));
    expect(screen.queryByTestId('trust-probation-banner')).not.toBeInTheDocument();

    dispatch(deny({ capability: 'agent_enroll' }));
    expect(await screen.findByTestId('trust-probation-banner')).toBeInTheDocument();
    expect(screen.getByText('Agent enrollment is temporarily unavailable.')).toBeInTheDocument();
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
  });

  it('renders installer_distribute capability copy', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response(status));
    render(<TrustProbationBanner />);
    dispatch(deny({ capability: 'installer_distribute' }));

    expect(await screen.findByText('Installer distribution is temporarily unavailable.')).toBeInTheDocument();
  });

  it('renders cardSettled null as pending in the checklist', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      response({
        ...status,
        checklist: { ...status.checklist, cardSettled: null },
      }),
    );
    render(<TrustProbationBanner />);
    dispatch(deny());

    const checklist = await screen.findByRole('list', { name: 'Verification checklist' });
    const cardItem = within(checklist).getByText('Card payment settled').parentElement;
    expect(cardItem).toHaveTextContent('pending');
    expect(cardItem).not.toHaveTextContent('complete');
  });

  it('claims the trust-denied event via preventDefault so runAction skips its fallback toast', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response(status));
    render(<TrustProbationBanner />);

    const event = dispatch(deny());

    await screen.findByTestId('trust-probation-banner');
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('TrustProbationBanner in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says everything in that language, also what only a screen reader reads', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response(status));
    render(<TrustProbationBanner />);
    dispatch(deny({ capability: 'device_execute' }));

    expect(await screen.findByText('Überprüfung ausstehend')).toBeInTheDocument();
    expect(screen.getByText('Die Ausführung von Skripten ist vorübergehend nicht verfügbar.')).toBeInTheDocument();
    const checklist = await screen.findByRole('list', { name: 'Checkliste für die Überprüfung' });
    expect(within(checklist).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '24 Stunden seit der Registrierungerledigt', 'E-Mail-Adresse bestätigterledigt', 'Kartenzahlung abgeschlossenausstehend',
    ]);
    expect(screen.getByRole('link', { name: 'Gespräch buchen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hinweis zur Überprüfung schließen' })).toBeInTheDocument();
    expect(screen.getByTestId('trust-probation-banner').textContent).not.toMatch(/temporarily|account|review|Verif/i);
  });

  it('says in that language that the review was requested', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response(status)).mockResolvedValueOnce(response({ requested: true }));
    render(<TrustProbationBanner />);
    dispatch(deny());

    fireEvent.click(await screen.findByRole('button', { name: 'Überprüfung anfordern' }));
    expect(await screen.findByRole('button', { name: 'Überprüfung angefordert' })).toBeDisabled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Überprüfung angefordert' }));
  });

  it('names a restricted account in that language without saying why', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(response({ ...status, trustState: 'restricted' }));
    render(<TrustProbationBanner />);
    dispatch(deny({ error: 'TRUST_RESTRICTED', capability: 'trust_page_publish' }));

    expect(await screen.findByText('Konto eingeschränkt')).toBeInTheDocument();
    expect(screen.getByText('Die Veröffentlichung im Vertrauenszentrum ist vorübergehend nicht verfügbar.')).toBeInTheDocument();
    expect(screen.getByText(/^Ihr Konto wird überprüft\./)).toBeInTheDocument();
  });
});
