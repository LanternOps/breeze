import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { applyLocale } from '../../lib/i18n';
import { LOCALE_STORAGE_KEY } from '../../lib/appearance';
import MissingFieldsHint from './MissingFieldsHint';

describe('MissingFieldsHint', () => {
  afterEach(async () => {
    localStorage.clear();
    await applyLocale('en');
  });

  // The server draws the page in English, and the language of the person follows when the page is alive.
  it('joins the fields in the language of the sentence, not in one that is still to come', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    render(<MissingFieldsHint id="hint" fields={['Organization', 'Subject']} testId="hint" />);
    expect(screen.getByTestId('hint')).toHaveTextContent('Still needed: Organization and Subject');
  });

  it('joins them in German once the page is German', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de-DE');
    await applyLocale('de-DE');
    render(<MissingFieldsHint id="hint" fields={['Organisation', 'Betreff']} testId="hint" />);
    expect(screen.getByTestId('hint')).toHaveTextContent('Organisation und Betreff');
  });
});
