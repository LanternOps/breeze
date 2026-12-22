/**
 * The form in which two file names, or two paths, are equal when a file system
 * of Windows or macOS may find one entry under both. `toLowerCase` alone is not
 * enough: macOS folds `ß` to `ss` and takes the two forms of a small sigma for
 * one, and it finds a composed letter under its decomposed form.
 *
 * It says "the same" in some cases in which Windows tells two names apart. Use
 * it where a question or a refusal too many does no harm, never to decide that
 * something may be replaced.
 */
export function foldDeviceFileName(name: string): string {
  return name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
}
