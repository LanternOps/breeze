import '@/lib/i18n';
import type { ResourceKey } from 'i18next';
import { addEnglish } from '@/lib/i18n/english';

// Every English text, for a test that checks the texts and not a component.
// A component test must not import this: it would hide a text the component does not bring.
const files = import.meta.glob<ResourceKey>('../locales/en/*.json', { eager: true, import: 'default' });
for (const [file, texts] of Object.entries(files)) addEnglish(file.slice(file.lastIndexOf('/') + 1, -'.json'.length), texts);
