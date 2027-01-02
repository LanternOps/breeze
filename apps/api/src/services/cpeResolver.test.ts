import { describe, expect, it } from 'vitest';
import { normalizeDisplayName, tokenize } from './cpeResolver';

describe('normalizeDisplayName', () => {
  const cases: Array<[string, string]> = [
    ['Google Chrome', 'google chrome'],
    ['Adobe Acrobat (64-bit)', 'adobe acrobat'],
    ['Mozilla Firefox ESR 115 (x64 en-US)', 'mozilla firefox esr'],
    ['Microsoft 365 Apps for business - en-us', 'microsoft 365 apps for business'],
    ['7-Zip 22.01 (x64)', '7-zip'],
    ['Notepad++ (32-bit x86)', 'notepad++'],
    ['  VLC   media  player  ', 'vlc media player'],
    ['Java 8 Update 351 (64-bit)', 'java 8 update'],
  ];
  it.each(cases)('normalizes %s', (input, expected) => {
    expect(normalizeDisplayName(input)).toBe(expected);
  });
});

describe('tokenize', () => {
  it('splits on non-alphanumeric, lowercases, drops empties', () => {
    expect(tokenize('Adobe Acrobat_Reader-DC')).toEqual(['adobe', 'acrobat', 'reader', 'dc']);
  });
  it('drops ++ / - punctuation via alnum-run split', () => {
    expect(tokenize('notepad++')).toEqual(['notepad']);
  });
});

import {
  buildCatalogIndex,
  loadCuratedDictionary,
  loadCpeDictionary,
  NONE,
  parseCpe,
  isWellFormedCpe,
  resolve,
  resolveStoreApp,
  type CatalogProduct,
} from './cpeResolver';

describe('parseCpe', () => {
  it('extracts vendor/product from cpe:2.3', () => {
    expect(parseCpe('cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*')).toEqual({ vendor: 'google', product: 'chrome' });
  });
  it('returns null for garbage', () => {
    expect(parseCpe('not-a-cpe')).toBeNull();
  });
});

describe('curated dictionary', () => {
  it('is keyed by normalized display name and maps to CPE tokens', () => {
    const dict = loadCuratedDictionary();
    expect(dict.get('google chrome')).toEqual({ vendor: 'google', product: 'chrome' });
    expect(dict.get('adobe acrobat')).toEqual({ vendor: 'adobe', product: 'acrobat' });
  });
  it('INVARIANT: every curated CPE token pair exists in the cpedict validation set', () => {
    const dict = loadCuratedDictionary();
    const cpedict = loadCpeDictionary();
    for (const [, { vendor, product }] of dict) {
      expect(cpedict.has(`${vendor}:${product}`), `${vendor}:${product} missing from cpedict`).toBe(true);
    }
  });
});

const CATALOG: CatalogProduct[] = [
  {
    id: 'p-chrome',
    normalizedName: 'chrome',
    normalizedVendor: 'google',
    cpe: 'cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*',
  },
  {
    id: 'p-firefox',
    normalizedName: 'firefox',
    normalizedVendor: 'mozilla',
    cpe: 'cpe:2.3:a:mozilla:firefox:*:*:*:*:*:*:*:*',
  },
  {
    id: 'p-acrobat',
    normalizedName: 'acrobat_reader',
    normalizedVendor: 'adobe',
    cpe: 'cpe:2.3:a:adobe:acrobat_reader:*:*:*:*:*:*:*:*',
  },
];

describe('buildCatalogIndex', () => {
  it('indexes exact name, vendor:product, and recall words', () => {
    const idx = buildCatalogIndex(CATALOG);

    expect(idx.byExactName.get('chrome')).toBe('p-chrome');
    expect(idx.byVendorProduct.get('google:chrome')).toBe('p-chrome');
    expect(idx.wordIndex.get('acrobat')).toEqual(new Set(['p-acrobat']));
    expect(idx.wordIndex.get('adobe')).toEqual(new Set(['p-acrobat']));
    expect(idx.meta.get('p-firefox')?.cpeVendor).toBe('mozilla');
    expect(idx.meta.get('p-acrobat')?.productTokens).toEqual(new Set(['acrobat', 'reader']));
  });

  it('marks ambiguous exact names null (two products, same normalized_name)', () => {
    const idx = buildCatalogIndex([
      ...CATALOG,
      {
        id: 'p-chrome2',
        normalizedName: 'chrome',
        normalizedVendor: 'other',
        cpe: 'cpe:2.3:a:other:chrome:*:*:*:*:*:*:*:*',
      },
    ]);

    expect(idx.byExactName.get('chrome')).toBeNull();
  });

  it('keys exact names via normalizeDisplayName so capitalized catalog rows are reachable (#2290)', () => {
    // The MSRC sync stores software_products.normalized_name verbatim from the CVRF
    // product name — capitalized. resolve() looks up normalizeDisplayName(displayName)
    // (lowercased). If the index keyed on the raw value, every capitalized catalog row
    // would be unreachable by exact match — the #2290/#2292 regression.
    const idx = buildCatalogIndex([
      {
        id: 'p-office',
        normalizedName: 'Microsoft 365 Apps for Enterprise',
        normalizedVendor: 'microsoft',
        cpe: 'cpe:2.3:a:microsoft:365_apps:*:*:*:*:enterprise:*:*:*',
      },
    ]);

    expect(idx.byExactName.get('microsoft 365 apps for enterprise')).toBe('p-office');
    expect(idx.byExactName.get('Microsoft 365 Apps for Enterprise')).toBeUndefined();
  });

  it('uses normalized name for productTokens when no cpe while vendor still feeds recall', () => {
    const idx = buildCatalogIndex([
      {
        id: 'p-internal',
        normalizedName: 'internal_tool',
        normalizedVendor: 'acme software',
        cpe: null,
      },
    ]);

    expect(idx.meta.get('p-internal')).toEqual({
      cpe: null,
      cpeVendor: null,
      cpeProduct: null,
      catalogVendor: 'acme software',
      productTokens: new Set(['internal', 'tool']),
      allWords: new Set(['internal', 'tool', 'acme', 'software']),
    });
    expect(idx.wordIndex.get('acme')).toEqual(new Set(['p-internal']));
  });
});

describe('resolve - Layer A', () => {
  const idx = buildCatalogIndex(CATALOG);
  const curated = loadCuratedDictionary();

  it('curated dict hit -> confidence curated, resolves to catalog product', () => {
    const r = resolve('Adobe Acrobat Reader DC (64-bit)', 'Adobe Inc.', idx, curated);
    expect(r).toMatchObject({
      productId: 'p-acrobat',
      confidence: 'curated',
      matchedVia: 'dictionary',
    });
  });

  it('exact normalized-name catalog hit -> confidence exact', () => {
    const r = resolve('Firefox', 'Mozilla', idx, curated);
    expect(r).toMatchObject({
      productId: 'p-firefox',
      confidence: 'exact',
      matchedVia: 'catalog_exact',
    });
  });

  it('curated hit whose CPE is absent from catalog -> productId null, matchedVia dictionary', () => {
    const r = resolve('Microsoft Teams', 'Microsoft', idx, curated);
    expect(r).toMatchObject({
      productId: null,
      cpe: null,
      confidence: 'none',
      matchedVia: 'dictionary',
    });
  });

  describe('products that share one vendor:product in MSRC data', () => {
    const product = (id: string, qualifiers: string): CatalogProduct => ({
      id,
      normalizedName: id,
      normalizedVendor: 'microsoft',
      cpe: `cpe:2.3:a:microsoft:${qualifiers}`,
    });
    const windows = product('OneDrive for Windows', 'onedrive:-:*:*:*:*:windows:*:*');
    const oneDrive = [windows, product('OneDrive for Android', 'onedrive:-:*:*:*:*:android:*:*')];
    const teams = [
      product('Microsoft Teams for Desktop', 'teams:*:*:*:*:*:*:*:*'),
      product('Microsoft Teams for Android', 'teams:-:*:*:*:*:android:*:*'),
      product('Teams Panels', 'teams:*:*:*:*:*:*:*:*'),
    ];

    it.each([
      ['Microsoft OneDrive', 'OneDrive for Windows', oneDrive],
      ['Microsoft Teams', 'Microsoft Teams for Desktop', teams],
    ])('%s resolves to %s in any catalog order', (name, expected, products) => {
      for (const catalog of [products, [...products].reverse()]) {
        expect(resolve(name, 'Microsoft Corporation', buildCatalogIndex(catalog), curated)).toMatchObject({
          productId: expected,
          confidence: 'curated',
        });
      }
    });

    it('does not use the mobile product when the desktop one is missing', () => {
      const index = buildCatalogIndex(oneDrive.filter((p) => p !== windows));
      expect(resolve('Microsoft OneDrive', 'Microsoft Corporation', index, curated).productId).toBeNull();
    });
  });

  // #15316: MSRC lists the mobile apps as microsoft:edge. Desktop Edge is
  // microsoft:edge_chromium, a CPE that the Extended Stable product shares.
  it('resolves desktop Edge to the desktop product, whatever the catalog order', () => {
    const edge = (id: string, normalizedName: string, cpe: string): CatalogProduct => ({
      id,
      normalizedName,
      normalizedVendor: 'microsoft',
      cpe: `cpe:2.3:a:microsoft:${cpe}`,
    });
    const products = [
      edge('p-edge', 'Microsoft Edge (Chromium-based)', 'edge_chromium:*:*:*:*:*:*:*:*'),
      edge('p-edge-extended', 'Microsoft Edge (Chromium-based) Extended Stable', 'edge_chromium:*:*:*:*:extended_stable:*:*:*'),
      edge('p-edge-ios', 'Microsoft Edge for iOS', 'edge:*:*:*:*:*:iphone_os:*:*'),
      edge('p-edge-android', 'Microsoft Edge for Android', 'edge:-:*:*:*:*:android:*:*'),
    ];
    for (const catalog of [products, [...products].reverse()]) {
      expect(resolve('Microsoft Edge', 'Microsoft Corporation', buildCatalogIndex(catalog), curated))
        .toMatchObject({ productId: 'p-edge', confidence: 'exact', matchedVia: 'catalog_exact' });
    }
  });

  it('does not trust curated entries when the supplied vendor disagrees', () => {
    const zoomCatalog: CatalogProduct[] = [
      {
        id: 'p-zoom',
        normalizedName: 'zoom_workplace',
        normalizedVendor: 'zoom',
        cpe: 'cpe:2.3:a:zoom:zoom:*:*:*:*:*:*:*:*',
      },
    ];
    const zoomCurated = new Map([['zoom', { vendor: 'zoom', product: 'zoom' }]]);

    const disagreement = resolve('Zoom', 'Acme Corp', buildCatalogIndex(zoomCatalog), zoomCurated);
    expect(disagreement.confidence).not.toBe('curated');

    const absentVendor = resolve('Zoom', null, buildCatalogIndex(zoomCatalog), zoomCurated);
    expect(absentVendor).toMatchObject({
      productId: 'p-zoom',
      confidence: 'curated',
      matchedVia: 'dictionary',
    });
  });
});

describe('resolve - Layer B (token) + guardrails', () => {
  const catalog: CatalogProduct[] = [
    ...CATALOG,
    {
      id: 'p-7zip',
      normalizedName: '7-zip_file_archiver',
      normalizedVendor: '7-zip',
      cpe: 'cpe:2.3:a:7-zip:7-zip:*:*:*:*:*:*:*:*',
    },
    {
      id: 'p-wireshark',
      normalizedName: 'wireshark_network_protocol_analyzer',
      normalizedVendor: 'wireshark',
      cpe: 'cpe:2.3:a:wireshark:wireshark:*:*:*:*:*:*:*:*',
    },
  ];
  const idx = buildCatalogIndex(catalog);
  const curated = loadCuratedDictionary();

  it('token match on long-tail name with vendor agreement -> fuzzy', () => {
    const r = resolve('Wireshark 4.2.0 (64-bit)', 'Wireshark Foundation', idx, curated);
    expect(r).toMatchObject({
      productId: 'p-wireshark',
      confidence: 'fuzzy',
      matchedVia: 'token',
    });
    expect(r.tokensMatched).toBeGreaterThanOrEqual(1);
  });

  it('GUARDRAIL: short vendor substring does not create agreement', () => {
    const caCatalog = buildCatalogIndex([
      {
        id: 'p-ca',
        normalizedName: 'agent',
        normalizedVendor: 'ca',
        cpe: 'cpe:2.3:a:ca:agent:*:*:*:*:*:*:*:*',
      },
    ]);

    const r = resolve('Canon Print Agent', 'Canon', caCatalog, new Map());
    expect(r.confidence).toBe('none');
    expect(r.productId).toBeNull();
  });

  it('GUARDRAIL: a shared 2-char vendor token does not create agreement (length>=3 floor)', () => {
    // cpe vendor "bq" (2 chars). Query vendor "Anon BQ Systems" tokenizes to {anon,bq,systems};
    // the ONLY overlap with "bq" is the 2-char token, and the query name matches the product
    // token "reader" (score 1). Only the length>=3 floor withholds this — remove it and the
    // 2-char "bq" collision would agree and return 'fuzzy'. This isolates that guard (the
    // Canon case above passes regardless of the floor, since 'canon' is never in {ca}).
    const bqCatalog = buildCatalogIndex([
      { id: 'p-bq', normalizedName: 'reader', normalizedVendor: 'bq', cpe: 'cpe:2.3:a:bq:reader:*:*:*:*:*:*:*:*' },
    ]);
    const r = resolve('Anon BQ Reader', 'Anon BQ Systems', bqCatalog, new Map());
    expect(r.confidence).toBe('none');
    expect(r.productId).toBeNull();
  });

  it('still allows legitimate vendor token agreement', () => {
    const r = resolve('Wireshark Protocol Analyzer', 'Wireshark Foundation', idx, new Map());
    expect(r).toMatchObject({
      productId: 'p-wireshark',
      confidence: 'fuzzy',
      matchedVia: 'token',
    });
  });

  it('GUARDRAIL: Microsoft Edge against a Chrome-only catalog -> withheld (no Edge->Chrome)', () => {
    const chromeOnly = buildCatalogIndex([CATALOG[0]!]);
    const r = resolve('Microsoft Edge', 'Microsoft Corporation', chromeOnly, new Map());
    expect(r.confidence).toBe('none');
    expect(r.productId).toBeNull();
  });

  it('GUARDRAIL: vendor disagreement withholds even if product word overlaps', () => {
    const r = resolve('Chrome Remover', 'Acme Software', buildCatalogIndex([CATALOG[0]!]), new Map());
    expect(r.confidence).toBe('none');
  });

  it('GUARDRAIL: missing vendor -> Layer B withholds', () => {
    const noExactIdx = buildCatalogIndex([
      {
        id: 'p-wireshark',
        normalizedName: 'wireshark_network_protocol_analyzer',
        normalizedVendor: 'wireshark',
        cpe: 'cpe:2.3:a:wireshark:wireshark:*:*:*:*:*:*:*:*',
      },
    ]);
    const r = resolve('Wireshark', null, noExactIdx, new Map());
    expect(r.confidence).toBe('none');
  });

  it('GUARDRAIL: vendor-only word match (no distinctive product token) withholds', () => {
    const withMs: CatalogProduct[] = [
      {
        id: 'p-ms365',
        normalizedName: '365_apps',
        normalizedVendor: 'microsoft',
        cpe: 'cpe:2.3:a:microsoft:365_apps:*:*:*:*:*:*:*:*',
      },
    ];
    const r = resolve('Microsoft Random Tool', 'Microsoft', buildCatalogIndex(withMs), new Map());
    expect(r.confidence).toBe('none');
  });

  it('GUARDRAIL: generic stopwords do not create token confidence', () => {
    const acmeAgent = buildCatalogIndex([
      {
        id: 'p-acme-agent',
        normalizedName: 'remote_agent',
        normalizedVendor: 'acme',
        cpe: 'cpe:2.3:a:acme:agent:*:*:*:*:*:*:*:*',
      },
    ]);

    const r = resolve('Acme Agent', 'Acme', acmeAgent, new Map());
    expect(r.confidence).toBe('none');
  });

  it('uses catalog vendor for token guardrails when a catalog product has no CPE', () => {
    const internalTool = buildCatalogIndex([
      {
        id: 'p-int',
        normalizedName: 'internal_tool',
        normalizedVendor: 'acme',
        cpe: null,
      },
    ]);

    const r = resolve('Acme Internal Tool', 'Acme', internalTool, new Map());
    expect(r).toMatchObject({
      productId: 'p-int',
      confidence: 'fuzzy',
      matchedVia: 'token',
    });
  });

  it('vendor alias equivalence (Adobe Inc. == adobe) - via token when not curated', () => {
    const adobeCat = buildCatalogIndex([CATALOG[2]!]);
    const r = resolve('Adobe Acrobat Reader', 'Adobe Inc.', adobeCat, new Map());
    expect(r).toMatchObject({ productId: 'p-acrobat', confidence: 'fuzzy', matchedVia: 'token' });
  });

  // Vendor names are compared as text.
  it.each(['constructor', '__proto__', 'Constructor Inc'])('compares the vendor name %s like any other', (vendor) => {
    const own = buildCatalogIndex([
      {
        id: 'p-own',
        normalizedName: 'toolbox',
        normalizedVendor: vendor,
        cpe: null,
      },
    ]);

    expect(resolve('Chrome Toolbox', vendor, buildCatalogIndex(CATALOG), curated)).toMatchObject({ productId: null, confidence: 'none' });
    expect(resolve('Google Chrome', vendor, buildCatalogIndex(CATALOG), curated)).toMatchObject({ productId: null, confidence: 'none' });
    expect(resolve('Toolbox Beta', vendor, own, curated)).toMatchObject({ productId: 'p-own', confidence: 'fuzzy' });
  });

  it('GUARDRAIL: tied token winners withhold', () => {
    const idxWithTie = buildCatalogIndex([
      {
        id: 'p-acme-admin',
        normalizedName: 'admin_console',
        normalizedVendor: 'acme',
        cpe: 'cpe:2.3:a:acme:console:*:*:*:*:*:*:*:*',
      },
      {
        id: 'p-acme-user',
        normalizedName: 'user_console',
        normalizedVendor: 'acme',
        cpe: 'cpe:2.3:a:acme:console:*:*:*:*:*:*:*:*',
      },
    ]);
    const r = resolve('Console Tool', 'Acme', idxWithTie, new Map());
    expect(r.confidence).toBe('none');
  });

  describe('GUARDRAIL: the installed name must have at least half of the product name (#14493)', () => {
    const msrcProduct = (name: string): CatalogProduct => ({
      id: name,
      normalizedName: name,
      normalizedVendor: 'microsoft',
      cpe: null,
    });
    const msrc = buildCatalogIndex(
      ['Xbox Gaming Services', 'Windows Notepad', 'Minecraft Bedrock Dedicated Server'].map(msrcProduct),
    );

    it.each(['Xbox Service', 'Minecraft Launcher'])('withholds %s, which shares one word', (name) => {
      expect(resolve(name, 'Microsoft Corporation', msrc, curated)).toMatchObject({
        productId: null,
        confidence: 'none',
      });
    });

    it.each([
      ['Gaming Services', 'Xbox Gaming Services'],
      ['Notepad', 'Windows Notepad'],
    ])('still matches %s to %s', (name, product) => {
      expect(resolve(name, 'Microsoft Corporation', msrc, curated)).toMatchObject({
        productId: product,
        confidence: 'fuzzy',
      });
    });

    it('does not count vendor words as shared', () => {
      const index = buildCatalogIndex([msrcProduct('Microsoft Remote Help Viewer')]);
      expect(resolve('Microsoft Help', 'Microsoft', index, curated).productId).toBeNull();
    });

    it('does not let a weaker candidate win when the best one is rejected', () => {
      const index = buildCatalogIndex([
        msrcProduct('Alpha Beta One Two Three Four Five'),
        msrcProduct('Alpha'),
      ]);
      expect(resolve('Alpha Beta', 'Microsoft', index, curated).productId).toBeNull();
    });

    it('still matches VLC, a short name with one of three words', () => {
      const index = buildCatalogIndex([
        {
          id: 'p-vlc',
          normalizedName: 'vlc media player',
          normalizedVendor: 'videolan',
          cpe: 'cpe:2.3:a:videolan:vlc_media_player',
        },
      ]);
      expect(resolve('VLC', 'VideoLAN', index, curated).productId).toBe('p-vlc');
    });
  });

  describe('GUARDRAIL: an extra distinctive word means another program (#15622)', () => {
    const product = (name: string, vendor: string, cpe: string | null = null): CatalogProduct => ({
      id: name,
      normalizedName: name,
      normalizedVendor: vendor,
      cpe,
    });
    const index = buildCatalogIndex([
      product('google chrome', 'google', 'cpe:2.3:a:google:chrome'),
      product('zoom', 'zoom', 'cpe:2.3:a:zoom:zoom'),
      product('Xbox Gaming Services', 'microsoft'),
      product('Windows Driver Kit (WDK)', 'microsoft'),
      product('Azure Storage Explorer', 'microsoft'),
      product('Visual C++ Redistributable Installer', 'microsoft'),
    ]);

    it.each([
      ['Chrome Remote Desktop Host', 'Google LLC'],
      ['Google Chrome OS Readiness Tool Bundle', 'Google LLC'],
      ['Zoom Outlook Plugin', 'Zoom'],
      ['Zoom Rooms', 'Zoom'],
      ['Gaming Services Repair Tool for PC', 'Microsoft Corporation'],
      ['Windows Software Development Kit - Windows 10.0.26100.1742', 'Microsoft Corporation'],
    ])('withholds %s', (name, vendor) => {
      expect(resolve(name, vendor, index, curated)).toEqual(NONE);
    });

    it.each([
      ['Google Chrome', 'Google LLC', 'google chrome', 'curated'],
      ['Zoom Workplace (64-bit)', 'Zoom', 'zoom', 'curated'],
      ['Google Chrome Beta', 'Google LLC', 'google chrome', 'fuzzy'],
      ['Microsoft Azure Storage Explorer', 'Microsoft Corporation', 'Azure Storage Explorer', 'fuzzy'],
      [
        'Microsoft Visual C++ 2013 Redistributable (x64) - 12.0.40664',
        'Microsoft Corporation',
        'Visual C++ Redistributable Installer',
        'fuzzy',
      ],
    ])('still matches %s', (name, vendor, productId, confidence) => {
      expect(resolve(name, vendor, index, curated)).toMatchObject({ productId, confidence });
    });
  });

  describe('PowerShell and version numbers (#15623)', () => {
    const msrc = (name: string): CatalogProduct => ({ id: name, normalizedName: name, normalizedVendor: 'microsoft', cpe: null });
    const catalog = [
      'PowerShell 7.7',
      'PowerShell 7.10',
      'PowerShell 7.6',
      'PowerShell 7.5 installed on Windows',
      'azl4 libvirt 11.6.0-7.azl4 on Azure Linux 4.0',
      'azl4 explorer 1.0 on Azure Linux 4.0',
      'Azure Storage Explorer',
      'Contoso 7.6',
    ].map(msrc);
    const index = buildCatalogIndex(catalog);

    it.each(['PowerShell 7-x64', 'PowerShell 7.6.11.0-x64', 'PowerShell 7-preview-x64', 'PowerShell'])(
      'recognises %s and leaves the minor version to the installed version',
      (name) => {
        expect(resolve(name, 'Microsoft Corporation', index, curated)).toMatchObject({
          productId: 'PowerShell 7.10',
          matchedVia: 'version_line',
        });
      },
    );

    it.each([
      ['Windows PowerShell 2.0 SDK', 'Microsoft Corporation'],
      ['PowerShell Universal', 'Ironman Software'],
      ['PowerShell 7-x64', 'Acme'],
    ])('does not take %s of %s for PowerShell', (name, vendor) => {
      expect(resolve(name, vendor, index, curated)).toEqual(NONE);
    });

    it('has no match when the catalog has no PowerShell', () => {
      expect(resolve('PowerShell 7-x64', 'Microsoft Corporation', buildCatalogIndex([msrc('Contoso 7.6')]), curated)).toEqual(NONE);
    });

    it('never matches on digits alone', () => {
      expect(resolve('Service 7.6 Client', 'Microsoft Corporation', index, curated)).toEqual(NONE);
    });

    it('does not let an Azure Linux package compete with a program', () => {
      expect(resolve('Azure Explorer', 'Microsoft Corporation', index, curated).productId).toBe('Azure Storage Explorer');
    });
  });

  it('GUARDRAIL: malformed winning CPE withholds', () => {
    const malformed = buildCatalogIndex([
      {
        id: 'p-acme-console',
        normalizedName: 'acme_console_manager',
        normalizedVendor: 'acme',
        cpe: 'cpe:2.3:a:acme:console:*:*:*:*:*:*:*:*',
      },
    ]);
    malformed.meta.set('p-acme-console', {
      ...malformed.meta.get('p-acme-console')!,
      cpe: 'not-a-cpe',
    });
    const r = resolve('Acme Console', 'Acme', malformed, new Map());
    expect(r.confidence).toBe('none');
  });
});

describe('resolveStoreApp - Store apps by package name (#15369)', () => {
  const product = (id: string, normalizedName: string, normalizedVendor = 'microsoft'): CatalogProduct => ({ id, normalizedName, normalizedVendor, cpe: null });
  const idx = buildCatalogIndex([
    product('p-notepad', 'Windows Notepad'),
    product('p-teams', 'Microsoft Teams for Desktop'),
    product('p-photos', 'Microsoft Photos', 'acme'),
  ]);

  it('matches a listed package to its MSRC product, also without a publisher', () => {
    for (const vendor of ['microsoft corporation', null, '']) {
      expect(resolveStoreApp('microsoft.windowsnotepad', vendor, idx)).toMatchObject({ productId: 'p-notepad', confidence: 'curated', matchedVia: 'dictionary' });
    }
  });

  it('matches nothing for another publisher, a product of another vendor or one missing in the catalog', () => {
    expect(resolveStoreApp('microsoft.windowsnotepad', 'acme', idx)?.productId).toBeNull();
    expect(resolveStoreApp('microsoft.windows.photos', 'microsoft corporation', idx)?.productId).toBeNull();
    expect(resolveStoreApp('microsoft.paint', 'microsoft corporation', idx)?.productId).toBeNull();
  });

  it.each([
    'msteams', 'microsoft.microsoftofficehub', 'microsoft.powerautomatedesktop', 'microsoft.screensketch', 'microsoft.windowsterminal',
    'microsoft.heifimageextension', 'microsoft.hevcvideoextension', 'microsoft.rawimageextension', 'microsoft.webmediaextensions',
  ])('%s is not in the dictionary: its versions cannot be compared yet', (name) => {
    expect(resolveStoreApp(name, 'microsoft corporation', idx)).toBeUndefined();
  });
});

describe('resolve - installed names without a catalog product (#14492)', () => {
  const product = (id: string, name: string, cpeProduct: string): CatalogProduct => ({
    id,
    normalizedName: name,
    normalizedVendor: 'microsoft',
    cpe: `cpe:2.3:a:microsoft:${cpeProduct}:*:*:*:*:*:*:*:*`,
  });
  const idx = buildCatalogIndex([
    product('p-photos', 'Microsoft Photos', 'photos'),
    product('p-onedrive', 'Microsoft OneDrive', 'onedrive'),
  ]);
  const curated = loadCuratedDictionary();

  it.each(['Microsoft Corporation', 'Microsoft', 'microsoft corporation'])(
    '"Photos" by %s is not the Store app Microsoft Photos',
    (vendor) => {
      expect(resolve('Photos', vendor, idx, curated)).toEqual(NONE);
    },
  );

  it('also stays without a product when the catalog has a product named exactly "photos"', () => {
    const exact = buildCatalogIndex([product('p-photos', 'photos', 'photos')]);
    expect(resolve('Photos', 'Microsoft Corporation', exact, curated)).toEqual(NONE);
  });

  it('still matches the full name "Microsoft Photos"', () => {
    expect(resolve('Microsoft Photos', 'Microsoft Corporation', idx, curated).productId).toBe('p-photos');
  });

  it('applies to the listed vendor only', () => {
    const acme = buildCatalogIndex([
      { id: 'p-acme', normalizedName: 'photos', normalizedVendor: 'acme', cpe: 'cpe:2.3:a:acme:photos:*:*:*:*:*:*:*:*' },
    ]);
    expect(resolve('Photos', 'Acme', acme, curated).productId).toBe('p-acme');
  });
});
