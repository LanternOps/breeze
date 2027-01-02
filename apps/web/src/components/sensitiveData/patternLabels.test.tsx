import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';

/** The ids of `sensitivePatternCatalog` (agent), and two short ones. */
const IDS = [
  'pii_ssn', 'pii_email', 'pci_card_number', 'phi_medical_reference', 'credential_aws_access_key', 'credential_private_key',
  'credential_secret_assignment', 'financial_account_reference', 'financial_iban', 'ssn', 'bank_account',
];

describe('what a scan found has a name in words', () => {
  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const)('in %s', async (locale) => {
    await loadLocale(locale);
    await act(async () => { await i18n.changeLanguage(locale); });
    try {
      const { patternLabel } = renderHook(() => useSensitiveDataLabels()).result.current;
      for (const id of IDS) {
        expect(patternLabel(id)).not.toMatch(/_|patterns\./);
        // A name, not the id with spaces.
        expect(patternLabel(id).toLowerCase()).not.toBe(id.replace(/_/g, ' '));
      }
      if (locale === 'de-DE') expect(patternLabel('bank_account')).toBe('Bankkontonummer oder Bankleitzahl');
      expect(patternLabel('a_later_pattern')).toBe('A later pattern');
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});
