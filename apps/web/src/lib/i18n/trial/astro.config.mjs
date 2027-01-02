// The trial: the configuration of apps/web with one plugin more.
//   cd apps/web && NODE_ENV=production npx astro build --config src/lib/i18n/trial/astro.config.mjs
import config from '../../../../astro.config.mjs';
import { textsForEachFile } from '../textsForEachFile.mjs';

export default { ...config, vite: { ...config.vite, plugins: [textsForEachFile(), ...config.vite.plugins] } };
