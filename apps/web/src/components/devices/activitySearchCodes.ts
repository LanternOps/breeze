import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

/** The most codes the server takes with a search. */
const MAX_CODES = 100;
/** Stands for every `agent.command.<type>` without an entry of its own. */
const QUEUED_COMMANDS = "agent.command.*";

/** The words of a text without accents and capitals, as somebody may type them. */
const wordsOf = (text: string): string[] =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The action codes whose shown name has every word of `search`, by the rule the
 * server has for the English names (`actionsNamed`): in any order, each word
 * from its start. Of the names that are made of a template only the queued
 * commands are found, by the words before the name of the command.
 */
export function activityCodesNamed(search: string, names: Record<string, unknown>): string[] {
  const asked = wordsOf(search);
  if (asked.length === 0) return [];
  return Object.entries(names)
    .filter(([code, name]) => {
      if (typeof name !== "string" || code.startsWith("api.fallback.") || (code.includes("*") && code !== QUEUED_COMMANDS)) return false;
      const words = wordsOf(name.replace("{command}", ""));
      return asked.every((part) => words.some((word) => word.startsWith(part)));
    })
    .map(([code]) => code)
    .slice(0, MAX_CODES);
}

/** `activityCodesNamed` for the names that the list shows in the person's language. */
export function useActivitySearchCodes(search: string): string[] {
  const { t } = useTranslation("admin");
  return useMemo(() => {
    const names: unknown = t("audit.actions", { returnObjects: true });
    return names !== null && typeof names === "object" ? activityCodesNamed(search, names as Record<string, unknown>) : [];
  }, [search, t]);
}
