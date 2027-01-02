// The tests of the web application, run with only the texts that each file names.
//   cd apps/web && npx vitest run --config src/lib/i18n/trial/vitest.config.mjs
import { fileURLToPath } from 'node:url';
import { mergeConfig } from 'vitest/config';
import config from '../../../../vitest.config.ts';
import { textsForEachFile } from '../textsForEachFile.mjs';

export default mergeConfig(config, {
  root: fileURLToPath(new URL('../../../../', import.meta.url)),
  plugins: [textsForEachFile({ everywhere: true })],
  test: { setupFiles: ['src/lib/i18n/trial/setup.ts'] },
});
