/** Attributes whose value a person reads or hears. */
export const TEXT_ATTRIBUTES = ['title', 'aria-label', 'aria-description', 'alt', 'placeholder'] as const;

/**
 * Every text below `root`, in document order: one line per element that has
 * text of its own, and one per attribute a person reads or hears. The nodes of
 * one element are joined, so how JSX splits a text does not show.
 */
export function renderedTexts(root: Element): string[] {
  const lines: string[] = [];
  for (const el of root.querySelectorAll('*')) {
    const tag = el.tagName.toLowerCase();
    for (const attribute of TEXT_ATTRIBUTES) {
      const value = el.getAttribute(attribute);
      if (value) lines.push(`${tag}[${attribute}]: ${value}`);
    }
    const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join('');
    if (own.trim()) lines.push(`${tag}: ${own}`);
  }
  return lines;
}
