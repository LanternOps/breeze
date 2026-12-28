/**
 * #11990: imported first by ai-action-review-report.ts. Modules under src/ log
 * while they load, and `--sample` is redirected into a JSON file, so every
 * console.log goes to stderr; the script writes its result to stdout itself.
 */
console.log = (...args: unknown[]) => console.error(...args);
