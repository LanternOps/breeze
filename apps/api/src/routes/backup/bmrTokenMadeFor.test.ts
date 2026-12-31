import { describe, expect, it } from 'vitest';
import { tokenMadeFor } from './bmrTokenMadeFor';

describe('tokenMadeFor', () => {
  it.each(['full', 'selective', 'bare_metal'])('names the kind of restore %s', (kind) => {
    expect(tokenMadeFor(kind, null)).toEqual({ restoreKind: kind });
  });

  it('leaves out a kind of restore it does not know', () => {
    expect(tokenMadeFor('something_else', null)).toEqual({});
  });

  it.each([
    ['the top level', { targetPaths: { '/a': '/b' } }, 1],
    ['the provider part', { providerConfig: { targetPaths: { '/a': '/b', '/c': '/d' } } }, 2],
    ['both: the helper uses the top level', { targetPaths: { '/a': '/b' }, providerConfig: { targetPaths: { '/c': '/d', '/e': '/f' } } }, 1],
    ['both, the top level empty', { targetPaths: {}, providerConfig: { targetPaths: { '/c': '/d', '/e': '/f' } } }, 2],
  ])('counts the mapped paths of %s', (_where, config, count) => {
    expect(tokenMadeFor('full', config)).toEqual({ restoreKind: 'full', mappedPathCount: count });
  });

  it('marks a token that a bare-metal recovery made for itself', () => {
    expect(tokenMadeFor('bare_metal', { bareMetalRecoveryId: '11111111-1111-4111-8111-111111111111' }))
      .toEqual({ restoreKind: 'bare_metal', fromRecovery: true });
  });

  it.each([
    ['no mapping', { targetPaths: {} }],
    ['an old list of paths', { targetPaths: ['/home', '/srv'] }],
    ['an old text', { targetPaths: '/home' }],
    ['a list of paths beside a readable part', { targetPaths: ['/home'], providerConfig: { targetPaths: { '/c': '/d' } } }],
    ['a mapping to something that is no path', { targetPaths: { '/home': 5 } }],
    ['a readable part beside a list of paths', { targetPaths: { '/a': '/b' }, providerConfig: { targetPaths: ['/home'] } }],
    ['a recovery on another kind of token', { bareMetalRecoveryId: '11111111-1111-4111-8111-111111111111' }],
    ['a recovery that is no id', { bareMetalRecoveryId: 'token=abc' }],
    ['unknown fields and notes', { notes: 'key AKIA123', vmName: 'x', provider: 's3', accessKey: 'k' }],
    ['a list', ['a']],
    ['a text', 'a'],
  ])('leaves out what it does not know: %s', (_name, config) => {
    expect(tokenMadeFor('full', config)).toEqual({ restoreKind: 'full' });
  });
});
