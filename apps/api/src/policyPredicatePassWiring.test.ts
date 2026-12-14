import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Boot wiring of the start-up policy pass. `index.ts` starts servers, workers
 * and migrations on import, so it cannot be imported in a unit test; these
 * guards read the source. The pass must start only after the API is serving,
 * workers are initialised and signal handlers are installed, must never be
 * awaited by bootstrap(), and must be stopped by graceful shutdown.
 */
const indexSource = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf-8');
const workerSource = readFileSync(fileURLToPath(new URL('./worker.ts', import.meta.url)), 'utf-8');

/** The source of `async function <name>(` up to the closing brace at column 0. */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`async function ${name}(`);
  expect(start, `${name} not found`).toBeGreaterThan(-1);
  const end = source.indexOf('\n}\n', start);
  expect(end, `${name} has no end`).toBeGreaterThan(start);
  return source.slice(start, end + 2);
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe('start-up policy pass wiring (index.ts)', () => {
  const bootstrap = functionBody(indexSource, 'bootstrap');
  const shutdown = functionBody(indexSource, 'shutdownRuntime');

  it('launches the pass once, as the last step of bootstrap, after the signal handlers', () => {
    expect(count(indexSource, 'startPolicyPredicatePass(')).toBe(1);
    expect(count(bootstrap, 'startPolicyPredicatePass(')).toBe(1);
    const launchAt = bootstrap.indexOf('startPolicyPredicatePass(');
    expect(bootstrap.lastIndexOf('installSignalHandlers();')).toBeGreaterThan(-1);
    expect(bootstrap.lastIndexOf('installSignalHandlers();')).toBeLessThan(launchAt);
    expect(bootstrap.indexOf('await initializeWorkers();')).toBeGreaterThan(-1);
    expect(bootstrap.indexOf('await initializeWorkers();')).toBeLessThan(launchAt);
    expect(bootstrap.indexOf('serve({')).toBeGreaterThan(-1);
    expect(bootstrap.indexOf('serve({')).toBeLessThan(launchAt);
    // Nothing follows the launch's try/catch.
    const tail = bootstrap.slice(launchAt).replace(/\s+/g, ' ');
    expect(tail).toMatch(/\} catch \(error\) \{.*\} \}$/);
  });

  it('a synchronous throw from the launch cannot reject bootstrap()', () => {
    const launchAt = bootstrap.indexOf('startPolicyPredicatePass(');
    const tryAt = bootstrap.lastIndexOf('try {', launchAt);
    expect(tryAt).toBeGreaterThan(bootstrap.lastIndexOf('installSignalHandlers();'));
    const block = bootstrap.slice(tryAt);
    const catchAt = block.indexOf('} catch (error) {');
    expect(catchAt).toBeGreaterThan(block.indexOf('startPolicyPredicatePass('));
    const handler = block.slice(catchAt, block.indexOf('\n  }', catchAt));
    // The handler logs and reports; it never rethrows or exits.
    expect(handler).not.toMatch(/\bthrow\b|process\.exit/);
    expect(handler).toContain('[policy-predicates] failed');
    expect(handler).toMatch(/captureException\(/);
    // Even the handler's own logging and reporting cannot throw out of it.
    expect(handler).toMatch(/try \{[\s\S]*captureException\([\s\S]*\} catch \{/);
  });

  it('never awaits the pass in bootstrap', () => {
    expect(bootstrap).not.toMatch(/await\s+[^;]*startPolicyPredicatePass/);
    expect(bootstrap).not.toMatch(/await\s+policyPredicatePass/);
  });

  it('shutdown stops the pass first and waits for it in the drain phase', () => {
    expect(shutdown).toMatch(/const policyPassStopped = policyPredicatePass\?\.stop\(\) \?\? Promise\.resolve\(\);/);
    expect(shutdown.indexOf('policyPredicatePass?.stop()')).toBeGreaterThan(shutdown.indexOf('shutdownInProgress = true;'));
    expect(shutdown.indexOf('policyPredicatePass?.stop()')).toBeLessThan(shutdown.indexOf('runShutdownPhases('));
    const drain = /\{ name: 'drain', tasks: \[([^\]]*)\] \}/.exec(shutdown);
    expect(drain).not.toBeNull();
    expect(drain![1]).toContain('() => policyPassStopped');
  });

  it('the worker entry point never imports the pass', () => {
    expect(workerSource).not.toContain('policyPredicatePass');
  });
});
