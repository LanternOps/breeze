/** What the patch pages write themselves is in the language of the reader, not English. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { i18n, loadLocale } from '@/lib/i18n';
import type { Patch } from './PatchList';
import PatchDetailsDrawer from './PatchDetailsDrawer';
import { normalizePatch, normalizeRing } from './patchHelpers';


const patch: Patch = { id: 'p1', title: 'App 2.0', severity: 'low', source: 'third_party', os: 'windows', releaseDate: '2026-10-14', approvalStatus: 'pending' };

beforeAll(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
afterAll(async () => { await i18n.changeLanguage('en'); });

it('the details of a patch name its source', () => {
  render(<PatchDetailsDrawer patchId="p1" patch={patch} rings={[]} onClose={() => {}} />);
  expect(screen.getByTestId('patch-details-source')).toHaveTextContent('Drittanbieter');
});

it('a patch and a ring without a name say so', () => {
  expect(normalizePatch({ id: 'p1' }, 0).title).toBe('Unbekannter Patch');
  expect(normalizeRing({ id: 'r1' }).name).toBe('(unbenannt)');
});
