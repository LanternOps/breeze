// The pages that are measured. The ids are those of ../narrow-windows/names.ts.
const id = (end) => `10000000-0000-4000-8000-00000000000${end}`;
export const ADDRESSES = {
  'sign-in': '/login',
  dashboard: '/',
  settings: '/settings',
  tickets: '/tickets',
  devices: '/devices',
  device: `/devices/${id('6')}`,
  quote: `/billing/quotes/${id('a')}`,
};
