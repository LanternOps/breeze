import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetch: vi.fn<(url: string) => Promise<Response>>(() => new Promise(() => {})) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: api.fetch,
  useAuthStore: Object.assign(
    (sel: (s: { tokens: null }) => unknown) => sel({ tokens: null }),
    { getState: () => ({ tokens: null }) },
  ),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import ApiKeyList, { type ApiKey, type ApiKeyStatus } from './ApiKeyList';
import RoleManager, { RoleUsersModal, type Role } from './RoleManager';
import UserList, { type MfaStatus, type User } from './UserList';

/*
 * The chips of the users, roles and API keys pages, measured against the theme
 * tokens (globals.css :root / .dark) and the Tailwind palette. They are text-xs
 * or smaller, so the bar is WCAG AA 4.5:1, also in a hovered or marked row.
 */

type Rgb = [number, number, number];
type Theme = 'light' | 'dark';

const css = readFileSync(join(import.meta.dirname, '../../styles/globals.css'), 'utf8');
const palette = readFileSync(createRequire(import.meta.url).resolve('tailwindcss/theme.css'), 'utf8');

function block(selector: RegExp): string {
  const start = css.search(selector);
  if (start < 0) throw new Error(`block not found: ${selector}`);
  return css.slice(start, css.indexOf('}', start));
}
const THEMES: Record<Theme, string> = {
  light: block(/^\s*:root\s*\{\s*$/m),
  dark: block(/^\s*\.dark\s*\{\s*$/m),
};

function hslToRgb(h: number, s: number, l: number): Rgb {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

function oklchToRgb(L: number, C: number, hue: number): Rgb {
  const a = C * Math.cos((hue * Math.PI) / 180);
  const b = C * Math.sin((hue * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => {
    const c = Math.min(1, Math.max(0, v));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  }) as Rgb;
}

function color(theme: Theme, name: string): Rgb | null {
  const token = THEMES[theme].match(new RegExp(`--${name}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`));
  if (token) return hslToRgb(Number(token[1]), Number(token[2]) / 100, Number(token[3]) / 100);
  const swatch = palette.match(new RegExp(`--color-${name}:\\s*oklch\\(([\\d.]+)%\\s+([\\d.]+)\\s+([\\d.]+)\\)`));
  return swatch ? oklchToRgb(Number(swatch[1]) / 100, Number(swatch[2]), Number(swatch[3])) : null;
}

/** The colour that `text-*` or `bg-*` paints; a `dark:` class wins in dark. */
function paintOf(classes: string, kind: 'text' | 'bg', theme: Theme): { rgb: Rgb; alpha: number } | null {
  for (const variant of theme === 'dark' ? ['dark:', ''] : ['']) {
    for (const name of classes.split(/\s+/)) {
      const match = name.match(new RegExp(`^${variant}${kind}-([a-z0-9-]+)(?:/(\\d+))?$`));
      const rgb = match && color(theme, match[1]!);
      if (rgb) return { rgb, alpha: match[2] ? Number(match[2]) / 100 : 1 };
    }
  }
  return null;
}

const over = (top: Rgb, alpha: number, under: Rgb): Rgb =>
  top.map((v, i) => v * alpha + under[i]! * (1 - alpha)) as Rgb;

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const ROWS: Record<string, [string, number] | null> = {
  row: null,
  'hovered row': ['muted', 0.4],
  'marked row': ['primary', 0.05],
};

function expectReadable(chip: HTMLElement) {
  for (const theme of ['light', 'dark'] as const) {
    const text = paintOf(chip.className, 'text', theme);
    if (!text) throw new Error(`no text colour in "${chip.className}"`);
    const fill = paintOf(chip.className, 'bg', theme);
    for (const [row, wash] of Object.entries(ROWS)) {
      let under = color(theme, 'card')!;
      if (wash) under = over(color(theme, wash[0])!, wash[1], under);
      if (fill) under = over(fill.rgb, fill.alpha, under);
      const [hi, lo] = [luminance(over(text.rgb, text.alpha, under)), luminance(under)].sort((x, y) => y - x);
      const ratio = (hi! + 0.05) / (lo! + 0.05);
      expect(ratio, `"${chip.textContent}" (${theme}, ${row}): ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
  }
}

const user: User = { id: 'u', name: 'Pat', email: 'pat@example.com', role: 'Technician', status: 'active', lastLogin: '-' };
const role: Role = {
  id: 'r', name: 'Night shift', description: null, scope: 'partner', isSystem: false, userCount: 0,
  createdAt: '2026-01-01', updatedAt: '2026-01-01',
};
const apiKey: ApiKey = {
  id: 'k', name: 'CI', keyPrefix: 'brz', scopes: ['ai:read'], createdAt: '2026-01-01', lastUsedAt: null,
  status: 'active', expiresAt: '2030-01-01', rateLimit: null, source: 'mcp_provisioning',
};

/** The API keys page with this key; the list reads it itself. */
async function renderKey(over: Partial<ApiKey> = {}) {
  api.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ ...apiKey, ...over }], pagination: { page: 1, limit: 50, total: 1 } })));
  render(<ApiKeyList onView={() => {}} />);
  return within(await screen.findByTestId('api-keys-table'));
}

/** A header, an option or a role name can have the same text as a chip. */
const chip = (text: string, scope: Pick<typeof screen, 'getAllByText'> = screen) => scope.getAllByText(text).find((el) => el.className.includes('rounded-full'))!;

describe('chips of the users, roles and API keys pages clear 4.5:1 in both themes', () => {
  it.each([
    ['active', 'Active'],
    ['invited', 'Invited'],
    ['disabled', 'Disabled'],
  ])('user status: %s', (status, label) => {
    render(<UserList users={[{ ...user, status }]} />);
    expectReadable(chip(label));
  });

  it.each<[MfaStatus, string]>([
    ['enrolled', 'Enrolled'],
    ['pending', 'Pending'],
    ['overdue', 'Overdue'],
    ['not_required', 'Not required'],
  ])('MFA status: %s', (mfaStatus, label) => {
    render(<UserList users={[{ ...user, mfaStatus }]} />);
    expectReadable(chip(label));
  });

  it('role type and required MFA', () => {
    render(<RoleManager roles={[{ ...role, forceMfa: true }, { ...role, id: 's', name: 'Built in', isSystem: true }]} onViewUsers={() => {}} />);
    const table = within(screen.getByTestId('roles-list-table'));
    expectReadable(table.getByText('Custom'));
    expectReadable(table.getByText('System'));
    expectReadable(table.getByTestId('role-mfa-required-badge'));
  });

  it.each([['active', 'Active'], ['invited', 'Invited'], ['disabled', 'Disabled']])('status in the users window of a role: %s', (status, label) => {
    render(<RoleUsersModal isOpen role={role} users={[{ ...user, status }]} onClose={() => {}} />);
    expectReadable(chip(label));
  });

  it.each<[ApiKeyStatus, string]>([
    ['active', 'Active'],
    ['revoked', 'Revoked'],
    ['expired', 'Expired'],
  ])('API key status: %s', async (status, label) => {
    expectReadable(chip(label, await renderKey({ status })));
  });

  it('API key origin and tool areas', async () => {
    const table = await renderKey();
    expectReadable(table.getByTitle(/bootstrap/i));
    expectReadable(table.getByTestId('api-key-mcp-domains-k'));
  });
});

describe('these pages take their colours from the theme', () => {
  const RAW_PALETTE = /(text|bg|border|ring)-(red|orange|amber|yellow|green|emerald|sky|blue|violet|purple|indigo|slate|gray)-\d{2,3}/;

  it.each(['UsersPage', 'UserList', 'RoleManager', 'ApiKeysPage', 'ApiKeyList', 'ApiKeyForm'])('%s has no raw palette colour', (file) => {
    const source = readFileSync(join(import.meta.dirname, `${file}.tsx`), 'utf8');
    expect(source.split('\n').filter((line) => RAW_PALETTE.test(line))).toEqual([]);
  });
});
