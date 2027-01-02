import { en } from './en';

type English = typeof en;
export type ViewerStringKey = keyof English;

type PlaceholderIn<Text> = Text extends `${string}{${infer Name}}${infer Rest}` ? Name | PlaceholderIn<Rest> : never;

declare const placeholders: unique symbol;

/**
 * A text with placeholders. Not a string on purpose: it cannot be shown before
 * `formatViewerString` has filled it in.
 */
export interface ViewerTemplate<Name extends string> {
  readonly [placeholders]: Name;
}

/** The catalog in use: a string per key, or a template where the text has placeholders. */
export type ViewerStrings = {
  readonly [Key in ViewerStringKey]: [PlaceholderIn<English[Key]>] extends [never]
    ? string
    : ViewerTemplate<PlaceholderIn<English[Key]>>;
};

/** The keys whose text can be shown as it is. */
export type PlainStringKey = {
  [Key in ViewerStringKey]: ViewerStrings[Key] extends string ? Key : never;
}[ViewerStringKey];

/** What a host replaces: any of the texts, with the same placeholders as the English one. */
export type ViewerStringOverrides = { readonly [Key in ViewerStringKey]?: string };

/** The English catalog with the host's texts over it. A key without a value stays English. */
export function viewerStrings(overrides: ViewerStringOverrides = {}): ViewerStrings {
  const given = Object.entries(overrides).filter(([, text]) => text !== undefined);
  return { ...en, ...Object.fromEntries(given) } as unknown as ViewerStrings;
}

/** For log lines and the `message` of an error. What is shown takes the catalog in use. */
export const ENGLISH = viewerStrings();

/** Fills in the placeholders. The values are used as they are, also when one looks like a placeholder. */
export function formatViewerString<Name extends string>(
  template: ViewerTemplate<Name>,
  values: Record<NoInfer<Name>, string | number>,
): string {
  const given: Record<string, string | number> = values;
  return (template as unknown as string).replace(
    /\{(\w+)\}/g,
    (placeholder, name: string) => (Object.prototype.hasOwnProperty.call(given, name) ? String(given[name]) : placeholder),
  );
}
