import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MailAddress } from './MailAddress';

describe('MailAddress', () => {
  const parts = (email: string) => {
    const { container } = render(<p><MailAddress email={email} /></p>);
    return { text: container.textContent, html: container.querySelector('p')!.innerHTML };
  };

  it('offers a break before the @ and before each dot, and keeps the text as it is', () => {
    expect(parts('firstname.lastname@example.com')).toEqual({
      text: 'firstname.lastname@example.com',
      html: 'firstname<wbr>.lastname<wbr>@example<wbr>.com',
    });
  });

  it('takes the last @ for the one between name and domain', () => {
    expect(parts('"a@b"@example.com').html).toBe('"a@b"<wbr>@example<wbr>.com');
  });

  it.each(['', 'no address', '@example.com'])('leaves %j alone', (value) => {
    expect(parts(value)).toEqual({ text: value, html: value });
  });
});
