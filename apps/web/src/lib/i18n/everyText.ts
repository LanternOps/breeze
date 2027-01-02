// Every English text. The web server draws with it, and so does the browser as long as the build does not
// give each file its own texts (./textsForEachFile.mjs puts an empty module in the place of this one).
import { addTexts } from './loadedTexts';

const files = import.meta.glob<{ default: Parameters<typeof addTexts>[0][string] }>('../../locales/en/*.json', { eager: true });
for (const [path, file] of Object.entries(files)) {
  const namespace = /\/([^/]+)\.json$/.exec(path)?.[1];
  if (namespace) addTexts({ [namespace]: file.default });
}
