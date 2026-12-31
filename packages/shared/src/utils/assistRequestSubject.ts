export function stripAssistSubjectBidi(text: string): string {
  return text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim();
}

export function cleanAssistSubject(text: string): string {
  return stripAssistSubjectBidi(text).replace(/[\t\r\n\u2028\u2029]+/g, ' ').trim();
}

/** Select the first non-empty line and keep the ellipsis inside the 80-code-point limit. */
export function subjectFromText(text: string): string {
  const line = stripAssistSubjectBidi(text)
    .split(/[\r\n\u2028\u2029]/).map((part) => part.trim()).find(Boolean) ?? '';
  const characters = Array.from(line);
  if (characters.length <= 80) return line;

  const lastSpace = characters.lastIndexOf(' ', 79);
  return characters.slice(0, lastSpace < 0 ? 79 : lastSpace).join('').trimEnd() + '…';
}
