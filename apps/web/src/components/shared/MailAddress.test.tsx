import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MailAddress } from './MailAddress';

describe('MailAddress', () => {
  const parts = (email: string) => {
    const { container } = render(<p><MailAddress email={email} /></p>);
    return { text: container.textContent, html: container.querySelector('p')!.innerHTML };
  };

  it('offers a break before the @, and keeps the text as it is', () => {
    expect(parts('firstname.lastname@example.com')).toEqual({
      text: 'firstname.lastname@example.com',
      html: 'firstname.lastname<wbr>@example.com',
    });
  });

  it('breaks at the last @ only', () => {
    expect(parts('"a@b"@example.com').html).toBe('"a@b"<wbr>@example.com');
  });

  it.each(['', 'no address', '@example.com'])('leaves %j alone', (value) => {
    expect(parts(value)).toEqual({ text: value, html: value });
  });
});
