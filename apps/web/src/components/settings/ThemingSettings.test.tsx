import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { i18n } from '../../lib/i18n';
import ThemingSettings from './ThemingSettings';

const mocks = vi.hoisted(() => ({
  saveUserPreferences: vi.fn(),
  applyLocale: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../lib/userPreferences', () => ({
  saveUserPreferences: mocks.saveUserPreferences,
}));

vi.mock('../shared/Toast', () => ({
  showToast: mocks.showToast,
}));

// `applyLocale` defaults to the real implementation (so the happy-path pt-BR
// flow below still exercises the actual lazy-chunk load); individual tests
// override it with mockResolvedValueOnce to simulate a locale-load failure
// without needing to break the real dynamic import. `real` is a mutable
// holder (not a plain `let`) so the vi.mock factory below — hoisted above
// this declaration — can safely close over it.
const real = vi.hoisted(() => ({
  applyLocale: undefined as unknown as typeof import('../../lib/i18n')['applyLocale'],
}));
vi.mock('../../lib/i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/i18n')>();
  real.applyLocale = actual.applyLocale;
  return {
    ...actual,
    applyLocale: (...args: Parameters<typeof actual.applyLocale>) => mocks.applyLocale(...args),
  };
});

describe('ThemingSettings language fieldset', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await i18n.changeLanguage('en');
    mocks.saveUserPreferences.mockReset();
    mocks.saveUserPreferences.mockImplementation(async (preferences) => preferences);
    mocks.showToast.mockReset();
    mocks.applyLocale.mockReset();
    mocks.applyLocale.mockImplementation((...args: Parameters<typeof real.applyLocale>) =>
      real.applyLocale(...args)
    );
  });

  it('renders all supported language options', () => {
    render(<ThemingSettings />);
    expect(screen.getByText('Language')).toBeInTheDocument();
    expect(screen.getByText('English')).toBeInTheDocument();
    expect(screen.getByText('Português (Brasil)')).toBeInTheDocument();
    expect(screen.getByText('Español (Latinoamérica)')).toBeInTheDocument();
    expect(screen.getByText('Français (France)')).toBeInTheDocument();
    expect(screen.getByText('Deutsch (Deutschland)')).toBeInTheDocument();
    expect(screen.getByText('Italiano (Italia)')).toBeInTheDocument();
    expect(screen.getByText('Türkçe (Türkiye)')).toBeInTheDocument();
  });

  it('applies and persists pt-BR when selected', async () => {
    const user = userEvent.setup();
    render(<ThemingSettings />);

    await user.click(screen.getByText('Português (Brasil)'));

    expect(mocks.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ locale: 'pt-BR' }),
      expect.any(String),
    );
    expect(window.localStorage.getItem('breeze.locale')).toBe('pt-BR');
    expect(await screen.findByText('Preferências de tema salvas.')).toBeInTheDocument();
  });

  it('says in German why the preferences could not be saved', async () => {
    await real.applyLocale('de-DE');
    mocks.saveUserPreferences.mockImplementation(async (_preferences, fallback) => { throw new Error(fallback); });
    const user = userEvent.setup();
    render(<ThemingSettings />);
    await user.click(screen.getByText('Dunkel'));
    expect(await screen.findByText(i18n.t('settings:themingSettings.failedToSaveThemingPreferences', { lng: 'de-DE' }))).toBeInTheDocument();
    expect(screen.queryByText('Failed to save theming preferences')).toBeNull();
  });

  it('shows an error toast instead of the success banner when the locale chunk fails to load', async () => {
    mocks.applyLocale.mockResolvedValueOnce({ locale: 'pt-BR', usedFallback: true });

    const user = userEvent.setup();
    render(<ThemingSettings />);

    await user.click(screen.getByText('Português (Brasil)'));

    expect(mocks.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ locale: 'pt-BR' }),
      expect.any(String),
    );
    // The preference itself still saved — only the language chunk failed —
    // so the unconditional success banner must not appear.
    expect(screen.queryByText('Theming preferences saved.')).not.toBeInTheDocument();
    expect(screen.queryByText('Preferências de tema salvas.')).not.toBeInTheDocument();

    // The appearance-store `locale` subscriber (wired up once, internally, by
    // '../../lib/i18n' itself) reacts to `applyAppearancePreferences` in
    // real time and isn't affected by this file's `applyLocale` export mock,
    // so by the time the toast fires the real i18n instance may already have
    // switched language — read the expected copy through `i18n.t` rather
    // than hardcoding one locale's string.
    expect(mocks.showToast).toHaveBeenCalledWith({
      type: 'error',
      message: i18n.t('settings:themingSettings.languageLoadFailed'),
    });
  });
});

describe('ThemingSettings time format (#12619)', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    await i18n.changeLanguage('en');
    mocks.saveUserPreferences.mockReset();
    mocks.saveUserPreferences.mockImplementation(async (preferences) => preferences);
    mocks.showToast.mockReset();
    mocks.applyLocale.mockReset();
    mocks.applyLocale.mockResolvedValue({ locale: 'de-DE', usedFallback: false });
  });

  it('picking a language does not save the automatic time format as a choice', async () => {
    const user = userEvent.setup();
    render(<ThemingSettings />);

    await user.click(screen.getByText('Deutsch (Deutschland)'));

    expect(mocks.saveUserPreferences).toHaveBeenCalledTimes(1);
    const saved = mocks.saveUserPreferences.mock.calls[0][0] as Record<string, unknown>;
    expect(saved.locale).toBe('de-DE');
    expect(saved).not.toHaveProperty('timeFormat');
    expect(window.localStorage.getItem('breeze.timeFormat')).toBeNull();
    // With nothing chosen, the de-DE console's clock is 24-hour.
    expect(screen.getByRole('button', { name: /15:45/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps a time format the user saved earlier when another setting changes', async () => {
    window.localStorage.setItem('breeze.timeFormat', '12h');
    const user = userEvent.setup();
    render(<ThemingSettings preferences={{ timeFormat: '12h' }} />);

    await user.click(screen.getByText('Deutsch (Deutschland)'));

    expect(mocks.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ locale: 'de-DE', timeFormat: '12h' }),
      expect.any(String),
    );
  });

  it('keeps a time format saved on the server when this browser has none stored', async () => {
    const user = userEvent.setup();
    render(<ThemingSettings preferences={{ timeFormat: '12h' }} />);
    expect(window.localStorage.getItem('breeze.timeFormat')).toBeNull();

    await user.click(screen.getByText('Deutsch (Deutschland)'));

    expect(mocks.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ locale: 'de-DE', timeFormat: '12h' }),
      expect.any(String),
    );
  });

  it('shows a 12-hour example on the 12-hour option in every locale', () => {
    const bundles = import.meta.glob<{ default: { themingSettings?: { pM?: string } } }>(
      '../../locales/*/settings.json',
      { eager: true },
    );
    const examples = Object.entries(bundles).map(([path, mod]) => [path, mod.default.themingSettings?.pM]);
    expect(examples.length).toBeGreaterThanOrEqual(8);
    for (const [path, example] of examples) {
      // "15:45 Uhr" under "12-hour" made the two options look the same.
      expect(example, path).toMatch(/\b3\D+45\b/);
      expect(example, path).not.toMatch(/15/);
    }
  });

  it('saves the time format when the user picks one', async () => {
    const user = userEvent.setup();
    render(<ThemingSettings />);

    await user.click(screen.getByRole('button', { name: /15:45/ }));

    expect(mocks.saveUserPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ timeFormat: '24h' }),
      expect.any(String),
    );
    expect(window.localStorage.getItem('breeze.timeFormat')).toBe('24h');
  });
});
