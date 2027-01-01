/** The plain name of a tool, from its wire name: write_range → "Write range". */
export function toolLabel(toolName: string): string {
  const words = toolName.split('_').join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
