import { render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getLoginContext } from '../../lib/loginContext';
import type { LoginContext } from '../../lib/loginContext';

vi.mock('../../lib/loginContext', () => ({
  getLoginContext: vi.fn(),
}));

import AuthPanelBranding from './AuthPanelBranding';

const mockedGetLoginContext = vi.mocked(getLoginContext);

function resolveWith(ctx: LoginContext) {
  mockedGetLoginContext.mockResolvedValue(ctx);
}

describe('AuthPanelBranding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders stock Breeze content when branding is null', async () => {
    resolveWith({ branding: null, partnerSso: null });

    render(<AuthPanelBranding tagline="The modern RMM platform." year={2027} />);

    // Stock wordmark + marketing copy present.
    expect(screen.getByText('Breeze')).toBeInTheDocument();
    expect(screen.getByText(/Effortless endpoint/i)).toBeInTheDocument();
    expect(screen.getByText('10,000+ endpoints')).toBeInTheDocument();
    // It stands before the h1 of the page.
    expect(screen.queryByRole('heading')).toBeNull();

    // Give the (null) effect a chance to run; content must stay stock.
    await Promise.resolve();
    expect(screen.getByText('10,000+ endpoints')).toBeInTheDocument();
    expect(screen.queryByTestId('partner-logo')).not.toBeInTheDocument();

    // The stock Breeze mark keeps its original size (only partner logos grew).
    const stockMark = screen.getByText('Breeze').previousElementSibling as SVGElement;
    expect(stockMark.tagName.toLowerCase()).toBe('svg');
    expect(stockMark.getAttribute('class')).toBe('h-8 w-8');
  });

  it('renders partner branding and drops marketing copy when branding is present', async () => {
    resolveWith({
      branding: { logoUrl: 'https://x/logo.png', accentColor: '#112233', headline: 'Acme IT' },
      partnerSso: null,
    });

    const { container } = render(<AuthPanelBranding tagline="The modern RMM platform." year={2027} />);

    await screen.findByText('Acme IT');

    // Marketing copy is gone.
    expect(screen.queryByText('10,000+ endpoints')).not.toBeInTheDocument();
    expect(screen.queryByText('Breeze')).not.toBeInTheDocument();

    // Partner logo present.
    const logo = screen.getByTestId('partner-logo') as HTMLImageElement;
    expect(logo).toBeInTheDocument();
    expect(logo.getAttribute('src')).toBe('https://x/logo.png');

    // #7899: the logo was a fixed 32px tall (h-8), capped at 180px wide, so a
    // round badge logo rendered unreadably small. It must render larger, scale
    // to fit (object-contain), and cap its width at min(panel width, 280px) so a
    // wide wordmark cannot overflow the ~242px-wide panel at the md breakpoint.
    const logoClasses = logo.className.split(/\s+/);
    expect(logoClasses).not.toContain('h-8');
    // Reporter follow-up: still too small at h-16/lg:h-20, so one step up.
    expect(logoClasses).not.toContain('h-16');
    expect(logoClasses).not.toContain('lg:h-20');
    expect(logoClasses).toContain('h-24');
    expect(logoClasses).toContain('lg:h-32');
    expect(logoClasses).toContain('object-contain');
    expect(logoClasses).toContain('max-w-[min(100%,280px)]');
    expect(logoClasses).not.toContain('max-w-[180px]');

    // Accent color applied to the panel background.
    const panel = container.firstElementChild as HTMLElement;
    expect(panel.style.backgroundColor).toBe('rgb(17, 34, 51)');
  });

  // #13209: the layout resolves the login context server-side and passes the
  // branding in, so the FIRST render (the SSR HTML) is already the partner's
  // panel. No client fetch, no stock-panel flash.
  it('renders server-resolved branding on the first render without fetching', () => {
    const { container } = render(
      <AuthPanelBranding
        tagline="t" year={2027}
        ssrBranding={{ logoUrl: 'https://x/logo.png', accentColor: '#112233', headline: 'Acme IT' }}
      />
    );

    // Synchronous: present on the first render, not after an effect.
    expect(screen.getByText('Acme IT')).toBeInTheDocument();
    expect(screen.getByTestId('partner-logo').getAttribute('src')).toBe('https://x/logo.png');
    expect(screen.queryByText('10,000+ endpoints')).not.toBeInTheDocument();
    expect((container.firstElementChild as HTMLElement).style.backgroundColor).toBe('rgb(17, 34, 51)');
    expect(mockedGetLoginContext).not.toHaveBeenCalled();
  });

  // RTL's render() flushes effects, so it cannot tell a first render from one
  // corrected by an effect. renderToString is the server render: what the
  // browser paints before hydration. This is the #13209 flash itself.
  it('server-renders the partner branding into the HTML (first paint)', () => {
    const html = renderToString(
      <AuthPanelBranding
        tagline="t" year={2027}
        ssrBranding={{ logoUrl: 'https://x/logo.png', accentColor: '#112233', headline: 'Acme IT' }}
      />
    );

    expect(html).toContain('Acme IT');
    expect(html).toContain('https://x/logo.png');
    expect(html).toContain('background-color:#112233');
    expect(html).not.toContain('10,000+ endpoints');
    expect(html).not.toContain('Breeze');
  });

  it('server-renders the stock panel when the server resolved no branding', () => {
    const html = renderToString(<AuthPanelBranding tagline="t" year={2027} ssrBranding={null} />);

    expect(html).toContain('10,000+ endpoints');
    expect(html).toContain('Breeze');
  });

  it('renders the stock panel without fetching when the server resolved no branding', async () => {
    render(<AuthPanelBranding tagline="t" year={2027} ssrBranding={null} />);

    expect(screen.getByText('10,000+ endpoints')).toBeInTheDocument();
    await Promise.resolve();
    expect(mockedGetLoginContext).not.toHaveBeenCalled();
  });

  it('falls back to the client lookup when the server could not resolve the context', async () => {
    resolveWith({
      branding: { logoUrl: null, accentColor: null, headline: 'Acme IT' },
      partnerSso: null,
    });

    render(<AuthPanelBranding tagline="t" year={2027} partnerSlug="acme-msp" ssrBranding={undefined} />);

    await screen.findByText('Acme IT');
    expect(mockedGetLoginContext).toHaveBeenCalledWith('acme-msp');
  });

  it('asks for the slug-scoped context when rendered for a partner slug (#4017)', async () => {
    resolveWith({ branding: null, partnerSso: null });

    render(<AuthPanelBranding tagline="t" year={2027} partnerSlug="acme-msp" />);

    await waitFor(() => expect(mockedGetLoginContext).toHaveBeenCalledWith('acme-msp'));
  });
});
