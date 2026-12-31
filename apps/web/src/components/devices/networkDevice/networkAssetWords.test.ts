import { describe, expect, it } from 'vitest';

type Catalog = Record<string, any>;
const catalogs = import.meta.glob<Catalog>('../../../locales/*/{devices,discovery}.json', { eager: true, import: 'default' });
const catalog = (language: string, name: string) => catalogs[`../../../locales/${language}/${name}.json`]!;

/** One word for a network asset in each language; the second is one the same page used beside it. */
const WORDS: Record<string, [asset: RegExp, other: RegExp]> = {
  'de-DE': [/asset/i, /gerät/i],
  en: [/asset/i, /device/i],
  'es-419': [/activo/i, /recurso|dispositivo/i],
  'fr-CA': [/actif/i, /appareil|ressource/i],
  'fr-FR': [/actif/i, /appareil|ressource/i],
  'it-IT': [/asset/i, /risorsa|dispositivo/i],
  'pt-BR': [/ativo/i, /recurso|dispositivo/i],
  'tr-TR': [/varlı/i, /cihaz/i],
};

describe('a network asset is called an asset', () => {
  it.each(Object.entries(WORDS))('%s', (language, [asset, other]) => {
    const page = catalog(language, 'devices').networkDeviceDetailPage;
    const discovery = catalog(language, 'discovery');
    for (const text of [
      page.probe.errors.noIp,
      page.autoLinkSuppressed,
      discovery.proxyConnect.discoveredThisAsset,
      discovery.discoveryPage.siteJumpOffs.networkAssets,
    ]) {
      expect(text).toMatch(asset);
      expect(text).not.toMatch(other);
    }
  });
});
