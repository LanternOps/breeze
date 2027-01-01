/** The plain name of an action, e.g. write_range → "Write range". */
export function toolLabel(toolName: string): string {
  const words = toolName.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
