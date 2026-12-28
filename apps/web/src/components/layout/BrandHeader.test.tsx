import { fireEvent, render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { describe, it, expect } from 'vitest';
import BrandHeader from './BrandHeader';

const PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('BrandHeader', () => {
  it('renders the Breeze SVG fallback when logoUrl is null', () => {
    const { container } = render(<BrandHeader logoUrl={null} name={null} />);
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('renders "Breeze" when there is no name', () => {
    render(<BrandHeader logoUrl={null} name={null} />);
    expect(screen.getByText('Breeze')).toBeInTheDocument();
  });

  it('renders the partner name when provided', () => {
    render(<BrandHeader logoUrl={null} name="Acme MSP" />);
    expect(screen.getByText('Acme MSP')).toBeInTheDocument();
    expect(screen.queryByText('Breeze')).not.toBeInTheDocument();
  });

  it('renders an <img> for a valid HTTPS URL', () => {
    render(<BrandHeader logoUrl="https://cdn.example.com/logo.png" name="Acme MSP" />);
    const img = screen.getByRole('img', { name: /acme msp logo/i }) as HTMLImageElement;
    expect(img.src).toBe('https://cdn.example.com/logo.png');
  });

  it('renders an <img> for a valid PNG data URI', () => {
    render(<BrandHeader logoUrl={PNG_DATA_URI} name="Acme MSP" />);
    expect(screen.getByRole('img', { name: /acme msp logo/i })).toBeInTheDocument();
  });

  it('falls back to the SVG for an unsafe URL', () => {
    const { container } = render(
      <BrandHeader logoUrl="javascript:alert(1)" name="Acme MSP" />
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('falls back to the SVG for an SVG data URI', () => {
    const { container } = render(
      <BrandHeader logoUrl="data:image/svg+xml;base64,PHN2Zy8+" name="Acme MSP" />
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('falls back to the SVG for an empty string logoUrl', () => {
    const { container } = render(<BrandHeader logoUrl="" name="Acme MSP" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });

  /** jsdom never decodes an image: report the size and fire the event. */
  const loadAs = (img: HTMLElement, width: number, height: number) => {
    Object.defineProperty(img, 'naturalWidth', { value: width, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: height, configurable: true });
    fireEvent.load(img);
  };

  it('gives a wide logo the whole row, without the name beside it', () => {
    render(<BrandHeader logoUrl="https://cdn.example.com/wide.png" name="Acme MSP" />);
    const img = screen.getByRole('img', { name: /acme msp logo/i });
    loadAs(img, 600, 120);
    expect(img.className).toMatch(/\bh-8\b/);
    expect(img.className).toMatch(/\bw-auto\b/);
    expect(img).toHaveAttribute('title', 'Acme MSP');
    expect(screen.queryByText('Acme MSP')).toBeNull();
  });

  it('keeps the name beside a square logo', () => {
    render(<BrandHeader logoUrl="https://cdn.example.com/mark.png" name="Acme MSP" />);
    const img = screen.getByRole('img', { name: /acme msp logo/i });
    loadAs(img, 200, 200);
    expect(img.className).toMatch(/\bw-7\b/);
    expect(screen.getByText('Acme MSP')).toBeInTheDocument();
  });

  it('shows a placeholder, not a name that then disappears, until the logo has loaded', () => {
    render(<BrandHeader logoUrl="https://cdn.example.com/wide.png" name="Acme MSP" />);
    expect(screen.getByTestId('brand-placeholder')).toBeInTheDocument();
    expect(screen.queryByText('Acme MSP')).toBeNull();
    loadAs(screen.getByRole('img', { name: /acme msp logo/i }), 600, 120);
    expect(screen.queryByTestId('brand-placeholder')).toBeNull();
  });

  it('falls back to the name when the logo cannot be loaded', () => {
    const { container } = render(<BrandHeader logoUrl="https://cdn.example.com/gone.png" name="Acme MSP" />);
    fireEvent.error(screen.getByRole('img', { name: /acme msp logo/i }));
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('Acme MSP')).toBeInTheDocument();
  });

  it('measures a new logo again', () => {
    const { rerender } = render(<BrandHeader logoUrl="https://cdn.example.com/wide.png" name="Acme MSP" />);
    loadAs(screen.getByRole('img', { name: /acme msp logo/i }), 600, 120);
    rerender(<BrandHeader logoUrl="https://cdn.example.com/mark.png" name="Acme MSP" />);
    loadAs(screen.getByRole('img', { name: /acme msp logo/i }), 200, 200);
    expect(screen.getByText('Acme MSP')).toBeInTheDocument();
  });

  it('does not show the Breeze name while the partner is still unknown', () => {
    render(<BrandHeader logoUrl={null} name={null} pending />);
    expect(screen.getByTestId('brand-placeholder')).toBeInTheDocument();
    expect(screen.queryByText('Breeze')).toBeNull();
  });
});
