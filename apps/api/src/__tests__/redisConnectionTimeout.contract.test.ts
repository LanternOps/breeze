import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(resolve(__dirname, '..', path), 'utf8');
}

// These two receivers have a dedicated BullMQ connection as their source.
// Check other receivers at the call site so aliases and injected clients are covered.
const bullMqReceivers = new Map([
  ['apps/api/src/services/redis.ts', 'getRedisConnection()'],
  ['apps/api/src/jobs/scriptVerifyReconciliation.integration.test.ts', '(await queue.client)'],
]);

function missingTimeouts(text: string, file: string): number[] {
  if (!/\.\s*duplicate\b/.test(text)) return [];
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const missing: number[] = [];

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'duplicate') {
      const receiver = node.expression.expression.getText(ast);
      const options = node.arguments[0];
      const hasTimeout = options && ts.isObjectLiteralExpression(options) && options.properties.some(prop =>
        (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
        && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
        && prop.name.text === 'commandTimeout');
      if (!hasTimeout && receiver !== bullMqReceivers.get(file)) {
        missing.push(ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
  return missing;
}

describe('Redis connection timeout ownership', () => {
  it('checks aliases and injected clients at the point of duplication', () => {
    expect(missingTimeouts(`const fromRequest = getRedis();
      const alias = fromRequest;
      alias?.duplicate();
      getRedis()!.duplicate({ connectionName: 'peer' });
      this.publisher.duplicate({ extra: { commandTimeout: 250 } });
      this.publisher.duplicate({ commandTimeout: timeoutMs });
      alias.duplicate({ commandTimeout: undefined });
      // alias.duplicate();
    `, 'ee/workspace/src/example.ts')).toEqual([3, 4, 5]);
  });

  describe('throughout the API and extensions', () => {
    const roots = ['apps/api/src', 'ee'];
    const scanned = new Map<string, number>();
    const failures: string[] = [];

    // Reads every source file, which takes longer than one test may on a busy machine.
    beforeAll(() => {
      const repo = resolve(__dirname, '../../../..');
      const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
      for (const root of roots) {
        const files = ts.sys.readDirectory(resolve(repo, root), extensions, ['**/node_modules/**', '**/dist/**']);
        scanned.set(root, files.length);
        for (const file of files) {
          const path = relative(repo, file).split('\\').join('/');
          const lines = missingTimeouts(readFileSync(file, 'utf8'), path);
          for (const line of lines) failures.push(`${path}:${line}`);
        }
      }
    }, 120_000);

    it('requires an explicit timeout on shared-client duplicates', () => {
      for (const root of roots) expect(scanned.get(root), root).toBeGreaterThan(0);
      expect(failures, 'Redis duplicates must declare their commandTimeout option').toEqual([]);
    });
  });

  it('scopes the command deadline to the shared request client', () => {
    const redis = source('services/redis.ts');
    const start = redis.indexOf('export function getRedis()');
    const end = redis.indexOf('export function isRedisAvailable()', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(redis.slice(start, end)).toMatch(/\bcommandTimeout\s*[:=]/);
    expect(redis.slice(0, start) + redis.slice(end)).not.toMatch(/\bcommandTimeout\b/);
    expect(redis).toMatch(/getRedisConnection\(\)\.duplicate\(/);
  });

  it.each(['services/eventDispatcher.ts', 'services/workspace/chatRunBridge.ts'])(
    'keeps the standalone subscriber in %s on its own connection', file => {
      const subscriber = source(file);
      expect(subscriber).toMatch(/new Redis\(/);
      expect(subscriber).not.toMatch(/\bcommandTimeout\b/);
    },
  );

  it.each([
    'routes/agentWs.ts',
    'services/clusterCacheBus.ts',
    '__tests__/integration/agentWsCredentialGeneration.integration.test.ts',
    '__tests__/integration/deviceReattachProtocol.integration.test.ts',
    '__tests__/integration/reattachStaleCallers.integration.test.ts',
  ])(
    'clears the inherited deadline on subscriber duplicates in %s', file => {
      const duplicates = [...source(file).matchAll(/\b(?:redis|getRedis\(\)!)\.duplicate\(([^)]*)\)/g)];
      expect(duplicates.length).toBeGreaterThan(0);
      for (const [, options] of duplicates) expect(options).toMatch(/commandTimeout\s*:\s*undefined\b/);
    },
  );
});
