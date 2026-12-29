import { describe, expect, it } from 'vitest';
import {
  DOCUMENTATION_SECTIONS,
  SECTION_PATH_SEGMENTS,
  isDocumentationSection,
  listFromResponse,
  stripSecretFields,
} from './documentationClient';

describe('documentation browse sections', () => {
  it('covers Files, Security, Backup, Passwords, and KBs exactly once', () => {
    expect([...DOCUMENTATION_SECTIONS]).toEqual(['files', 'security', 'backup', 'passwords', 'kbs']);
  });

  it('maps kbs to the knowledge-base upstream segment', () => {
    expect(SECTION_PATH_SEGMENTS.kbs).toBe('knowledge-base');
    expect(SECTION_PATH_SEGMENTS.files).toBe('files');
    expect(SECTION_PATH_SEGMENTS.security).toBe('security');
    expect(SECTION_PATH_SEGMENTS.backup).toBe('backup');
    expect(SECTION_PATH_SEGMENTS.passwords).toBe('passwords');
  });

  it('recognizes only the five sections', () => {
    expect(isDocumentationSection('files')).toBe(true);
    expect(isDocumentationSection('kbs')).toBe(true);
    expect(isDocumentationSection('knowledge-base')).toBe(false);
    expect(isDocumentationSection('')).toBe(false);
  });
});

describe('stripSecretFields', () => {
  it('removes secret-looking keys recursively, keeping metadata', () => {
    expect(
      stripSecretFields({
        id: '1',
        title: 'VPN password',
        username: 'vpn-user',
        password: 'hunter2',
        value: 'hunter2',
        nested: { token: 'abc', label: 'ok' },
        list: [{ secret: 'x', name: 'n' }],
      }),
    ).toEqual({
      id: '1',
      title: 'VPN password',
      username: 'vpn-user',
      nested: { label: 'ok' },
      list: [{ name: 'n' }],
    });
  });

  it('passes non-objects through unchanged', () => {
    expect(stripSecretFields('x')).toBe('x');
    expect(stripSecretFields(null)).toBeNull();
    expect(stripSecretFields(42)).toBe(42);
  });
});

describe('listFromResponse', () => {
  it('accepts a bare array', () => {
    expect(listFromResponse([{ id: '1' }])).toEqual([{ id: '1' }]);
  });

  it('unwraps items, data, results, and companies envelopes', () => {
    expect(listFromResponse({ items: [{ id: '1' }] })).toEqual([{ id: '1' }]);
    expect(listFromResponse({ data: [{ id: '1' }] })).toEqual([{ id: '1' }]);
    expect(listFromResponse({ results: [{ id: '1' }] })).toEqual([{ id: '1' }]);
    expect(listFromResponse({ companies: [{ id: '1' }] })).toEqual([{ id: '1' }]);
  });

  it('returns an empty list for non-list bodies', () => {
    expect(listFromResponse({})).toEqual([]);
    expect(listFromResponse(null)).toEqual([]);
    expect(listFromResponse('nope')).toEqual([]);
  });
});
