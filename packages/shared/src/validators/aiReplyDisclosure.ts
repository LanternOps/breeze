/**
 * AI-run helpdesk loop W07 (#4176, W00 C8): the disclosure line of a
 * customer-visible AI reply.
 *
 * The partner words the sentence; the code owns the prefix and its position.
 * The line is `${prefix} · ${line}`, and the prefix ("AI assistant" in
 * English) is locked: a partner who writes "Thanks!" still ships
 * "AI assistant · Thanks!". That prefix is the disclosure.
 *
 * Stored at `partners.settings.ticketing.aiReplies = { line?, revision? }`.
 * Partner only, with no org override (it is the MSP's voice). The client
 * sends only `line`; the PATCH handler bumps `revision` server-side whenever
 * the line changes, so every distinct wording has a distinct version
 * (`String(1000 + revision)`). The default wording is version
 * `AI_REPLY_DISCLOSURE_DEFAULT_VERSION`, pinned by a hash test.
 *
 * The version is pinned on each offered reply intent; the release rebuilds
 * the line and refuses (digest mismatch) when the wording changed since.
 */
import { z } from 'zod';
import type { SupportedLocale } from '../types';

export const AI_REPLY_DISCLOSURE_LINE_MIN = 20;
export const AI_REPLY_DISCLOSURE_LINE_MAX = 250;
/** W06's AI_REPLY_DISCLOSURE_MAX_CHARS, repeated here so the resolver never produces a line the composer refuses. */
const DISCLOSURE_MAX_CODE_POINTS = 300;
export const AI_REPLY_DISCLOSURE_SEPARATOR = ' · ';
export const AI_REPLY_DISCLOSURE_PARTNER_TOKEN = '{partner_name}';

/** Bump when any default below changes (the hash test fails until you do). */
export const AI_REPLY_DISCLOSURE_DEFAULT_VERSION = 1;

export const AI_REPLY_DISCLOSURE_DEFAULTS: Record<SupportedLocale, { prefix: string; line: string }> = {
  en: {
    prefix: 'AI assistant',
    line: '{partner_name} uses an AI assistant to answer routine requests. Reply to this message to reach our team.',
  },
  'pt-BR': {
    prefix: 'Assistente de IA',
    line: '{partner_name} usa um assistente de IA para responder a solicitações de rotina. Responda a esta mensagem para falar com nossa equipe.',
  },
  'es-419': {
    prefix: 'Asistente de IA',
    line: '{partner_name} usa un asistente de IA para responder solicitudes de rutina. Responda a este mensaje para comunicarse con nuestro equipo.',
  },
  'fr-FR': {
    prefix: 'Assistant IA',
    line: '{partner_name} utilise un assistant IA pour répondre aux demandes courantes. Répondez à ce message pour contacter notre équipe.',
  },
  'fr-CA': {
    prefix: 'Assistant IA',
    line: '{partner_name} utilise un assistant IA pour répondre aux demandes courantes. Répondez à ce message pour joindre notre équipe.',
  },
  'de-DE': {
    prefix: 'KI-Assistent',
    line: '{partner_name} nutzt einen KI-Assistenten, um Routineanfragen zu beantworten. Antworten Sie auf diese Nachricht, um unser Team zu erreichen.',
  },
  'it-IT': {
    prefix: 'Assistente IA',
    line: '{partner_name} utilizza un assistente IA per rispondere alle richieste di routine. Rispondi a questo messaggio per contattare il nostro team.',
  },
  'tr-TR': {
    prefix: 'Yapay zekâ asistanı',
    line: '{partner_name}, rutin talepleri yanıtlamak için bir yapay zekâ asistanı kullanır. Ekibimize ulaşmak için bu mesajı yanıtlayın.',
  },
};

const URL_LIKE = /https?:\/\/|www\./i;

/** A plain one-line sentence: no newline, no link, no template token. */
function isPlainSentence(line: string): boolean {
  return !/[\r\n]/.test(line) && !URL_LIKE.test(line) && !line.includes('{{');
}

const disclosureLineSchema = z
  .string()
  .trim()
  .min(AI_REPLY_DISCLOSURE_LINE_MIN)
  .max(AI_REPLY_DISCLOSURE_LINE_MAX)
  .refine(isPlainSentence, { message: 'Use one plain sentence: no line breaks, links or {{tokens}}' });

/** The PATCH /partners/me write shape for `settings.ticketing.aiReplies`. `null`/absent = the default wording. */
export const aiReplyDisclosureSettingsSchema = z
  .object({
    line: disclosureLineSchema.nullable().optional(),
  })
  .strict();
export type AiReplyDisclosureSettings = z.infer<typeof aiReplyDisclosureSettingsSchema>;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Tolerant read of the stored block. A stored line that no longer validates reads as null (the default). */
export function readAiReplyDisclosureSettings(partnerSettings: unknown): { line: string | null; revision: number } {
  const raw = asRecord(asRecord(asRecord(partnerSettings).ticketing).aiReplies);
  const parsedLine = disclosureLineSchema.safeParse(raw.line);
  const revision = typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0;
  return { line: parsedLine.success ? parsedLine.data : null, revision };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').normalize('NFC').trim();
}

function codePoints(text: string): string[] {
  return Array.from(text);
}

/**
 * The disclosure line and its version for a partner and recipient locale.
 * Canonical (one line, NFC, trimmed) and at most 300 code points: a long
 * partner name is cut to fit.
 */
export function resolveAiReplyDisclosure(
  partner: { name: string; settings: unknown },
  locale: SupportedLocale,
): { disclosureLine: string; disclosureVersion: string } {
  const defaults = AI_REPLY_DISCLOSURE_DEFAULTS[locale] ?? AI_REPLY_DISCLOSURE_DEFAULTS.en;
  const stored = readAiReplyDisclosureSettings(partner.settings);
  const template = stored.line ?? defaults.line;
  const disclosureVersion = stored.line !== null ? String(1000 + stored.revision) : String(AI_REPLY_DISCLOSURE_DEFAULT_VERSION);

  const head = `${oneLine(defaults.prefix)}${AI_REPLY_DISCLOSURE_SEPARATOR}`;
  const build = (name: string) => oneLine(`${head}${oneLine(template).split(AI_REPLY_DISCLOSURE_PARTNER_TOKEN).join(name)}`);

  let name = oneLine(partner.name) || 'Our team';
  let line = build(name);
  while (codePoints(line).length > DISCLOSURE_MAX_CODE_POINTS && codePoints(name).length > 1) {
    const over = codePoints(line).length - DISCLOSURE_MAX_CODE_POINTS;
    const tokens = Math.max(1, template.split(AI_REPLY_DISCLOSURE_PARTNER_TOKEN).length - 1);
    name = oneLine(codePoints(name).slice(0, Math.max(1, codePoints(name).length - Math.ceil(over / tokens))).join(''));
    line = build(name);
  }
  if (codePoints(line).length > DISCLOSURE_MAX_CODE_POINTS) {
    line = oneLine(codePoints(line).slice(0, DISCLOSURE_MAX_CODE_POINTS).join(''));
  }
  return { disclosureLine: line, disclosureVersion };
}
