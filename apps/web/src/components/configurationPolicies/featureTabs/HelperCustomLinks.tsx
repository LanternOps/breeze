import { Plus, X } from "lucide-react";
import {
  ASSIST_CUSTOM_LINK_LABEL_MAX,
  ASSIST_CUSTOM_LINK_URL_MAX,
  ASSIST_MAX_CUSTOM_LINKS,
  isAssistCustomLinkLabel,
  isAssistCustomLinkUrl,
} from "@breeze/shared";
import { i18n } from "@/lib/i18n";

// Custom links in the menu of the Assist icon (#13240 W03, #9849). The rules
// are the shared validator's, which the API and Assist apply too: https only,
// a host, no user name or password, no quotes, spaces or brackets; a visible
// label of 1-40 characters.

export type CustomLinkValue = { label: string; url: string };
export type CustomLinkErrors = Record<number, { label?: "required" | "tooLong" | "invisible"; url?: "url" }>;

export function validateCustomLinks(links: CustomLinkValue[]): CustomLinkErrors {
  const errors: CustomLinkErrors = {};
  links.forEach((link, i) => {
    const e: CustomLinkErrors[number] = {};
    const label = link.label.trim();
    if (label === "") e.label = "required";
    else if ([...label].length > ASSIST_CUSTOM_LINK_LABEL_MAX) e.label = "tooLong";
    else if (!isAssistCustomLinkLabel(label)) e.label = "invisible";
    if (!isAssistCustomLinkUrl(link.url.trim())) e.url = "url";
    if (e.label || e.url) errors[i] = e;
  });
  return errors;
}

/** What is saved: trimmed links; `undefined` (omitted) when there are none. */
export function cleanCustomLinks(links: CustomLinkValue[]): CustomLinkValue[] | undefined {
  const out = links.map((l) => ({ label: l.label.trim(), url: l.url.trim() }));
  return out.length > 0 ? out : undefined;
}

/** Stored links as editable rows; anything malformed is shown, not dropped. */
export function readCustomLinks(raw: unknown): CustomLinkValue[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, ASSIST_MAX_CUSTOM_LINKS).map((l) => ({
    label: typeof l?.label === "string" ? l.label : "",
    url: typeof l?.url === "string" ? l.url : "",
  }));
}

type Props = {
  links: CustomLinkValue[];
  errors: CustomLinkErrors;
  disabled?: boolean;
  onChange: (links: CustomLinkValue[]) => void;
};

export default function HelperCustomLinks({ links, errors, disabled, onChange }: Props) {
  const full = links.length >= ASSIST_MAX_CUSTOM_LINKS;
  const set = (i: number, patch: Partial<CustomLinkValue>) =>
    onChange(links.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const labelError = (code: "required" | "tooLong" | "invisible") =>
    code === "required"
      ? i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkLabelRequired")
      : code === "tooLong"
        ? i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkLabelTooLong", { max: ASSIST_CUSTOM_LINK_LABEL_MAX })
        : i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkLabelInvisible");

  return (
    <div className="space-y-3" data-testid="helper-custom-links">
      <div>
        <h4 className="text-sm font-medium">{i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinks")}</h4>
        <p className="text-xs text-muted-foreground">{i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinksHelp")}</p>
      </div>
      {links.map((link, i) => {
        const e = errors[i] ?? {};
        const n = i + 1;
        const labelId = `helper-link-${i}-label-error`;
        const urlId = `helper-link-${i}-url-error`;
        return (
          <div key={i} className="grid gap-2 rounded-md border bg-background p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
            <div>
              <input
                type="text"
                value={link.label}
                disabled={disabled}
                aria-label={i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkLabelNumbered", { n })}
                aria-invalid={e.label ? true : undefined}
                aria-describedby={e.label ? labelId : undefined}
                placeholder={i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkLabelPlaceholder")}
                onChange={(ev) => set(i, { label: ev.target.value })}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              {e.label && (
                <p id={labelId} className="mt-1 text-xs text-destructive">
                  {labelError(e.label)}
                </p>
              )}
            </div>
            <div>
              <input
                type="text"
                inputMode="url"
                value={link.url}
                disabled={disabled}
                maxLength={ASSIST_CUSTOM_LINK_URL_MAX}
                aria-label={i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkUrlNumbered", { n })}
                aria-invalid={e.url ? true : undefined}
                aria-describedby={e.url ? urlId : undefined}
                placeholder="https://status.example.com"
                onChange={(ev) => set(i, { url: ev.target.value })}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              {e.url && (
                <p id={urlId} className="mt-1 text-xs text-destructive">
                  {i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinkUrlRule")}
                </p>
              )}
            </div>
            <button
              type="button"
              disabled={disabled}
              aria-label={
                link.label.trim()
                  ? i18n.t("policies:configurationPolicies.featureTabs.helperTab.removeCustomLinkNamed", { label: link.label.trim() })
                  : i18n.t("policies:configurationPolicies.featureTabs.helperTab.removeCustomLinkNumbered", { n })
              }
              onClick={() => onChange(links.filter((_, j) => j !== i))}
              className="inline-flex h-9 w-9 items-center justify-center rounded-md border text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        );
      })}
      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={disabled || full}
          title={full ? i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinksFull", { max: ASSIST_MAX_CUSTOM_LINKS }) : undefined}
          onClick={() => onChange([...links, { label: "", url: "" }])}
          className="inline-flex h-9 items-center gap-1 rounded-md border px-3 text-sm font-medium disabled:opacity-50"
        >
          <Plus className="h-4 w-4" />
          {i18n.t("policies:configurationPolicies.featureTabs.helperTab.addCustomLink")}
        </button>
        <span className="text-xs text-muted-foreground">
          {i18n.t("policies:configurationPolicies.featureTabs.helperTab.customLinksCount", { n: links.length, max: ASSIST_MAX_CUSTOM_LINKS })}
        </span>
      </div>
    </div>
  );
}
