/** Select the first non-empty line and keep the ellipsis inside the 80-code-point limit. */
export function subjectFromText(text: string): string {
  const line = text.split(/[\r\n]/).map((part) => part.trim()).find(Boolean) ?? '';
  const characters = Array.from(line);
  if (characters.length <= 80) return line;

  const lastSpace = characters.lastIndexOf(' ', 79);
  return characters.slice(0, lastSpace < 0 ? 79 : lastSpace).join('').trimEnd() + '…';
}
