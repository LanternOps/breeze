// The item name a detail page puts in front of `document.title`
// ("Acme Dental · Organization | Breeze RMM"). Held here, outside the React
// hook that sets it (components/layout/usePageItemName.ts), so the i18n title
// sync can keep the name when it re-translates the rest of the title.
let activePrefix: string | null = null;

export function getPageItemPrefix(): string | null {
  return activePrefix;
}

export function setPageItemPrefix(prefix: string | null): void {
  activePrefix = prefix;
}

export function stripPageItemName(title: string): string {
  return activePrefix && title.startsWith(activePrefix) ? title.slice(activePrefix.length) : title;
}
