import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

/** The most codes the server takes with a search. */
const MAX_CODES = 250;
/** Stands for every `agent.command.<type>` without an entry of its own. */
const QUEUED_COMMANDS = "agent.command.*";
const ONE_QUEUED_COMMAND = /^agent\.command\.[a-z0-9_]+$/;

/** The words of a text without accents and capitals, as somebody may type them. */
const wordsOf = (text: string): string[] =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The action codes whose shown name has every word of `search`, by the rule the
 * server has for the English names (`actionsNamed`): in any order, each word
 * from its start. Of the names that are made of a template only the queued
 * commands are found: all of them by the words before the name of the command,
 * one by its name.
 */
export function activityCodesNamed(search: string, names: Record<string, unknown>): string[] {
  const asked = wordsOf(search);
  if (asked.length === 0) return [];
  const codes = Object.entries(names)
    .filter(([code, name]) => {
      if (typeof name !== "string" || code.startsWith("api.fallback.") || (code.includes("*") && code !== QUEUED_COMMANDS)) return false;
      const words = wordsOf(name.replace("{command}", ""));
      return asked.every((part) => words.some((word) => word.startsWith(part)));
    })
    .map(([code]) => code);
  // All queued commands hold each of them.
  return (codes.includes(QUEUED_COMMANDS) ? codes.filter((code) => !ONE_QUEUED_COMMAND.test(code)) : codes).slice(0, MAX_CODES);
}

/** `activityCodesNamed` for the names that the list shows in the person's language. */
export function useActivitySearchCodes(search: string): string[] {
  const { t } = useTranslation("admin");
  return useMemo(() => {
    const textsOf = (key: string): Record<string, unknown> => {
      const texts: unknown = t(/* i18n-dynamic */ key, { returnObjects: true });
      return texts !== null && typeof texts === "object" ? (texts as Record<string, unknown>) : {};
    };
    const actions = textsOf("audit.actions");
    const queued = String(actions[QUEUED_COMMANDS] ?? "{command}");
    const commands = Object.entries(textsOf("audit.commands"))
      .map(([type, name]) => [`agent.command.${type}`, queued.replace("{command}", String(name))]);
    return activityCodesNamed(search, { ...actions, ...Object.fromEntries(commands) });
  }, [search, t]);
}
