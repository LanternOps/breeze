import { describe, expect, it } from 'vitest';
import { CLIENT_AI_ADDIN_APPS, clientAiAddinManifests, parseClientAiAddinUrls } from './clientAiAddins';

const ALL = 'excel=https://excel.example.com,word=https://word.example.com,powerpoint=https://powerpoint.example.com,outlook=https://outlook.example.com';

describe('parseClientAiAddinUrls', () => {
  it.each([undefined, '', '   '])('reads %j as not set', (raw) => {
    expect(parseClientAiAddinUrls(raw)).toEqual({ urls: {}, problems: [] });
  });

  it('reads the address of each add-in, without a closing slash', () => {
    expect(parseClientAiAddinUrls(' excel = https://excel.example.com/ , word=https://word.example.com:8443,')).toEqual({
      urls: { excel: 'https://excel.example.com', word: 'https://word.example.com:8443' },
      problems: [],
    });
  });

  it('reads a name without an address as a program that is not served', () => {
    expect(parseClientAiAddinUrls('excel=https://excel.example.com,word=, outlook = ')).toEqual({
      urls: { excel: 'https://excel.example.com' },
      problems: [],
    });
  });

  it.each([
    ['http', 'excel=http://excel.example.com'],
    ['another scheme', 'excel=javascript:alert(1)'],
    ['no name', 'https://excel.example.com'],
    ['an unknown program', 'teams=https://teams.example.com'],
    ['a name of an object property', 'constructor=https://teams.example.com'],
    ['a user name in the address', 'excel=https://someone@excel.example.com'],
    ['a query', 'excel=https://excel.example.com/?a=b'],
    ['a fragment', 'excel=https://excel.example.com/#a'],
    ['the file in place of its folder', 'excel=https://excel.example.com/manifest.xml'],
    // The add-ins load /config.json and their scripts from the root of their host.
    ['a folder', 'word=https://addins.example.com/word'],
    ['one address for two programs', 'excel=https://addins.example.com,word=https://addins.example.com/'],
    ['the same program twice', 'excel=https://a.example.com,excel=https://b.example.com'],
  ])('refuses %s, and does not repeat the value', (_what, raw) => {
    const { problems } = parseClientAiAddinUrls(raw);
    expect(problems).toHaveLength(1);
    expect(problems[0]).not.toContain('example.com');
    expect(problems[0]).not.toContain('alert');
  });
});

describe('clientAiAddinManifests', () => {
  it('names the file of each program, always in the same order', () => {
    expect(clientAiAddinManifests(ALL)).toEqual([
      { app: 'excel', url: 'https://excel.example.com/manifest.xml' },
      { app: 'word', url: 'https://word.example.com/manifest.xml' },
      { app: 'powerpoint', url: 'https://powerpoint.example.com/manifest.xml' },
      { app: 'outlook', url: 'https://outlook.example.com/manifest.xml' },
    ]);
  });

  it('has null for a program whose address is not set', () => {
    expect(clientAiAddinManifests('outlook=https://outlook.example.com').map(({ url }) => url)).toEqual([
      null, null, null, 'https://outlook.example.com/manifest.xml',
    ]);
    expect(clientAiAddinManifests('')).toEqual(CLIENT_AI_ADDIN_APPS.map((app) => ({ app, url: null })));
  });
});
