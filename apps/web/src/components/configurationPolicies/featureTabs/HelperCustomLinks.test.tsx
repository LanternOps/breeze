import { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import HelperCustomLinks, { validateCustomLinks, type CustomLinkValue } from './HelperCustomLinks';

function Harness({ initial = [] as CustomLinkValue[] }) {
  const [links, setLinks] = useState<CustomLinkValue[]>(initial);
  return (
    <>
      <HelperCustomLinks links={links} errors={validateCustomLinks(links)} onChange={setLinks} />
      <output data-testid="value">{JSON.stringify(links)}</output>
    </>
  );
}

const value = () => JSON.parse(screen.getByTestId('value').textContent ?? '[]') as CustomLinkValue[];

describe('HelperCustomLinks (#13240 W03, #9849)', () => {
  it('adds, edits and removes custom links up to eight', () => {
    render(<Harness />);
    const add = screen.getByRole('button', { name: 'Add link' });
    fireEvent.click(add);
    fireEvent.change(screen.getByRole('textbox', { name: 'Link 1 label' }), { target: { value: 'Status' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Link 1 address' }), {
      target: { value: 'https://status.example.com' },
    });
    expect(value()).toEqual([{ label: 'Status', url: 'https://status.example.com' }]);

    for (let i = 0; i < 7; i++) fireEvent.click(add);
    expect(value()).toHaveLength(8);
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('8 of 8 links')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Status' }));
    expect(value()).toHaveLength(7);
    expect(value()[0]).toEqual({ label: '', url: '' });
    expect((add as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the https rule and refuses an http link', () => {
    render(<Harness initial={[{ label: 'Old', url: 'http://a.example' }]} />);
    expect(screen.getByText(/Links must start with https:\/\/ and open in the default browser/)).toBeTruthy();
    expect(screen.getByText('Use an https:// address with a host name, no user name or password, and no spaces, quotes or < > { } | ^ ` characters.')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Link 1 address' }).getAttribute('aria-invalid')).toBe('true');
  });

  it('refuses credentials in the address and invisible characters in the label', () => {
    expect(validateCustomLinks([{ label: 'A', url: 'https://u:p@a.example' }])).toEqual({ 0: { url: 'url' } });
    expect(validateCustomLinks([{ label: 'A', url: 'https://x@a.example' }])).toEqual({ 0: { url: 'url' } });
    expect(validateCustomLinks([{ label: 'A', url: 'https://a.example/x"&y' }])).toEqual({ 0: { url: 'url' } });
    expect(validateCustomLinks([{ label: '\u202Eexe', url: 'https://a.example' }])).toEqual({ 0: { label: 'invisible' } });
    expect(validateCustomLinks([{ label: 'a\u200Bb', url: 'https://a.example' }])).toEqual({ 0: { label: 'invisible' } });
    expect(validateCustomLinks([{ label: ' ', url: 'https://a.example' }])).toEqual({ 0: { label: 'required' } });
    expect(validateCustomLinks([{ label: 'x'.repeat(41), url: 'https://a.example' }])).toEqual({ 0: { label: 'tooLong' } });
    expect(validateCustomLinks([{ label: 'Status', url: 'https://status.example.com/x' }])).toEqual({});
  });
});
