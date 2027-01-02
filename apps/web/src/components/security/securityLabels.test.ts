import { afterEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import '../../__tests__/allEnglish';
import {
  adminIssueLabel, osLabel, recommendationStatusLabel, scanStatusLabel, scanTypeLabel, scoreStatusLabel,
  securityFactorLabel, severityLabel, threatCategoryLabel, threatStatusLabel, trendLabel,
} from './securityLabels';

const t = (key: string): string => i18n.t(key as never, { ns: 'security' }) as string;

describe('securityLabels', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each([
    [severityLabel, 'high', 'High'],
    [threatStatusLabel, 'in_progress', 'In progress'],
    [threatStatusLabel, 'allowed', 'Restored'],
    [threatStatusLabel, 'removed', 'Removed'],
    [threatCategoryLabel, 'pup', 'PUP'],
    [threatCategoryLabel, 'PUA', 'PUA'],
    [recommendationStatusLabel, 'dismissed', 'Dismissed'],
    [scoreStatusLabel, 'no_data', 'No data'],
    [trendLabel, 'declining', 'Declining'],
    [scanTypeLabel, 'quick', 'Quick Scan'],
    [scanStatusLabel, 'waiting_for_device', 'Waiting for the device'],
    [osLabel, 'macos', 'macOS'],
  ] as const)('%o of %s is %s', (label, raw, words) => {
    expect(label(raw, t).toLowerCase()).toBe(words.toLowerCase());
    expect(label(raw, t).charAt(0)).toBe(words.charAt(0));
  });

  it('shows no raw key and no raw value for what the API sends', () => {
    for (const issue of ['default_account', 'weak_password', 'stale_account']) {
      expect(adminIssueLabel(issue, t)).not.toMatch(/_|\./);
    }
    for (const factor of ['overall', 'antivirus', 'firewall', 'encryption', 'password_policy', 'admin_accounts', 'patch_compliance', 'vulnerability_management']) {
      expect(securityFactorLabel(factor, t)).not.toMatch(/_|securityTrendsPage/);
    }
  });

  it('shows a value it does not know in sentence case, and none as Unknown', () => {
    expect(threatCategoryLabel('coin_miner', t)).toBe('Coin miner');
    expect(threatStatusLabel('constructor', t)).toBe('Constructor');
    expect(severityLabel(null, t)).toBe('Unknown');
    expect(osLabel('', t)).toBe('Unknown');
    expect(osLabel('FreeBSD', t)).toBe('FreeBSD');
  });

  it('follows the language of the console', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(severityLabel('high', t)).toBe('Hoch');
    expect(threatCategoryLabel('malware', t)).toBe('Schadsoftware');
    expect(threatStatusLabel('restored', t)).toBe('Wiederhergestellt');
  });
});
