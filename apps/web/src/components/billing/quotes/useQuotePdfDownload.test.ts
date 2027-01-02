import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(async () => ({ ok: false, status: 500 })) }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast }));

import { i18n, loadLocale } from '../../../lib/i18n';
import { useQuotePdfDownload } from './useQuoteImage';

describe('useQuotePdfDownload', () => {
  it('says in the language of the page that the PDF could not be downloaded', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      const { result } = renderHook(() => useQuotePdfDownload({ id: 'q1', quoteNumber: 'Q-1' }));
      await act(() => result.current.downloadPdf());
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Die Angebots-PDF konnte nicht heruntergeladen werden.' }));
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
