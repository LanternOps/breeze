import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const pageSource = readFileSync(new URL('./[id].astro', import.meta.url), 'utf8');

it('tells the view that the customer comes from the payment page, so Pay is not in the first HTML either', () => {
  expect(pageSource).toMatch(/<InvoiceDetailView[\s\S]*?returned=\{Astro\.url\.searchParams\.get\('paid'\) === '1'\}/);
});
