import { describe, it, expect } from 'vitest';
import {
  SENSITIVE_TOPIC_CATEGORIES,
  normalizeForScreen,
  screenReplyAlwaysHuman,
  screenReplyForSensitiveTopics,
  sensitiveTopicCategories,
} from './sensitiveTopicScreen';
import { SENSITIVE_TOPIC_TERMS } from './sensitiveTopicTerms';

const clean = {
  subject: 'Printer',
  body: 'The printer on the second floor shows a paper jam error.',
  latestCustomerMessage: null,
  draft: 'Which printer is it, and what does the screen say?',
  requesterVerification: 'matched_contact' as string | null,
  requesterPartyCount: 1,
  deviceNames: ['PRN-01'],
};

describe('screenReplyAlwaysHuman', () => {
  it.each([
    ['credentials', 'en', 'Can you reset my password?'],
    ['credentials', 'de', 'Bitte Passwortänderung für mich'],
    ['credentials', 'tr', 'Şifremi unuttum'],
    ['mfa', 'en', 'My 2FA code never arrives'],
    ['mfa', 'fr', "Je n'ai pas reçu le code de vérification"],
    ['account_access', 'en', "I'm locked out of my account"],
    ['account_access', 'it', 'Mi serve accesso al mio account'],
    ['mail_forwarding', 'de', 'Bitte E-Mail-Weiterleitung einrichten'],
    ['mail_forwarding', 'es', '¿Pueden reenviar mis correos?'],
    ['payment', 'en', 'Our new bank details are attached'],
    ['payment', 'pt', 'Segue o boleto para pagamento'],
    ['purchase', 'en', 'Can we buy two more laptops?'],
    ['purchase', 'es', 'Necesito un presupuesto'],
    ['legal', 'en', 'Our lawyer will be in touch'],
    ['legal', 'tr', 'KVKK kapsamında talep'],
    ['complaint', 'en', 'This is unacceptable, I want to speak to a manager'],
    ['complaint', 'fr', 'Je suis très déçu'],
    ['security_settings', 'en', 'Please turn off the firewall'],
    ['security_settings', 'it', 'Devo disattivare la sicurezza'],
  ])('%s (%s) holds as reply_sensitive_topic', (category, _lang, body) => {
    expect(screenReplyAlwaysHuman({ ...clean, body })).toBe('reply_sensitive_topic');
    expect(sensitiveTopicCategories([body])).toContain(category);
  });

  it('holding is the safe direction: "I reset my password and now the printer won\'t print" holds', () => {
    expect(screenReplyAlwaysHuman({ ...clean, body: "I reset my password and now the printer won't print" })).toBe(
      'reply_sensitive_topic',
    );
  });

  it.each([
    'The printer on the second floor shows a paper jam error.',
    'Outlook crashes when I open an attachment.',
    'Mein Bildschirm flackert seit heute Morgen.',
    'La impresora no imprime.',
    "L'imprimante ne s'allume plus.",
    'Il monitor non si accende.',
    'O mouse parou de funcionar.',
    'Yazıcı çalışmıyor.',
  ])('an ordinary ticket passes: %s', (body) => {
    expect(screenReplyAlwaysHuman({ ...clean, body })).toBeNull();
  });

  it.each(['p a s s w o r d', 'pass\u200Bword', 'PASSWORT', 'mot-de-passe', 'İPTAL'])('obfuscated %s still holds', (body) => {
    expect(screenReplyAlwaysHuman({ ...clean, body })).toBe('reply_sensitive_topic');
  });

  it('bounded terms do not fire inside words', () => {
    expect(sensitiveTopicCategories(['The fan makes a spinning noise'])).not.toContain('credentials');
    expect(sensitiveTopicCategories(['The pricey monitor flickers'])).not.toContain('purchase');
    expect(sensitiveTopicCategories(['My PIN does not work'])).toContain('credentials');
  });

  it('a sensitive draft holds even when the customer text is clean', () => {
    expect(screenReplyAlwaysHuman({ ...clean, draft: 'Please send me your password.' })).toBe('reply_sensitive_topic');
  });

  it('an uncovered script holds; one stray non-Latin character does not', () => {
    expect(screenReplyAlwaysHuman({ ...clean, body: 'Принтер не печатает документы уже второй день' })).toBe(
      'reply_sensitive_topic',
    );
    expect(sensitiveTopicCategories(['Принтер не печатает документы уже второй день'])).toContain('unscreened_script');
    expect(screenReplyAlwaysHuman({ ...clean, body: 'The printer in room 東 shows a paper jam error.' })).toBeNull();
  });

  it('a long Latin text does not dilute an uncovered-script text beside it: each text is judged alone', () => {
    const longEnglish = 'The printer on the second floor shows a paper jam error every morning since Monday and nobody can fix it.';
    expect(screenReplyAlwaysHuman({ ...clean, subject: longEnglish.repeat(3), body: 'Принтер не печатает документы уже второй день' })).toBe(
      'reply_sensitive_topic',
    );
  });

  it('a draft in an uncovered script holds too', () => {
    expect(screenReplyAlwaysHuman({ ...clean, draft: 'Пожалуйста, перезагрузите принтер и попробуйте снова.' })).toBe(
      'reply_sensitive_topic',
    );
  });

  it('a word mixing Latin and lookalike letters (e.g. Cyrillic \u0430 in "p\u0430ssword") holds', () => {
    expect(sensitiveTopicCategories(['Please reset my p\u0430ssword'])).toContain('unscreened_script');
    expect(screenReplyAlwaysHuman({ ...clean, body: 'Please reset my p\u0430ssword' })).toBe('reply_sensitive_topic');
  });

  it.each([
    ['format characters', 'Please reset my p\u200B\u0430\u200Bssword'],
    ['punctuation', 'Please reset my p.\u0430.ssword'],
    ['hyphens', 'Please reset my p-\u0430-ssword'],
  ])('a lookalike word split by %s still holds', (_n, body) => {
    expect(sensitiveTopicCategories([body])).toContain('unscreened_script');
  });

  it('any format character (\\p{Cf}) is stripped before matching, not only the common zero-width ones', () => {
    expect(normalizeForScreen('pass\u2063word')).toBe('password'); // INVISIBLE SEPARATOR
    expect(normalizeForScreen('pass\u200Eword')).toBe('password'); // LEFT-TO-RIGHT MARK
    expect(screenReplyAlwaysHuman({ ...clean, body: 'reset my pass\u2064word' })).toBe('reply_sensitive_topic');
  });

  it('an unverified requester holds first, whatever the text', () => {
    for (const v of ['created_contact', 'staff_selected', 'none', null]) {
      expect(screenReplyAlwaysHuman({ ...clean, body: 'Can you reset my password?', requesterVerification: v })).toBe(
        'reply_requester_unverified',
      );
    }
  });

  it('a merged multi-requester ticket holds only when the draft names a device', () => {
    expect(screenReplyAlwaysHuman({ ...clean, requesterPartyCount: 2, draft: 'We restarted prn-01.' })).toBe(
      'reply_multi_requester_ticket',
    );
    expect(screenReplyAlwaysHuman({ ...clean, requesterPartyCount: 2, draft: 'Is it working now?' })).toBeNull();
    expect(screenReplyAlwaysHuman({ ...clean, requesterPartyCount: 1, draft: 'We restarted PRN-01.' })).toBeNull();
  });

  it('the run flag adds a hold the screen did not find, and never removes one', () => {
    expect(screenReplyAlwaysHuman({ ...clean, runFlaggedSensitive: true })).toBe('reply_sensitive_topic');
    expect(screenReplyAlwaysHuman({ ...clean, body: 'reset my password', runFlaggedSensitive: false })).toBe(
      'reply_sensitive_topic',
    );
  });

  it('sensitive topic outranks multi-requester', () => {
    expect(
      screenReplyAlwaysHuman({ ...clean, body: 'reset my password', requesterPartyCount: 2, draft: 'PRN-01 is fine' }),
    ).toBe('reply_sensitive_topic');
  });
});

describe('term lists', () => {
  it('every category has at least one term in each of the seven languages', () => {
    for (const c of SENSITIVE_TOPIC_CATEGORIES.filter((x) => x !== 'unscreened_script')) {
      for (const lang of ['en', 'de', 'es', 'fr', 'it', 'pt', 'tr'] as const) {
        expect(
          (SENSITIVE_TOPIC_TERMS as Record<string, Record<string, readonly string[]>>)[c]?.[lang]?.length,
          `${c}/${lang}`,
        ).toBeGreaterThan(0);
      }
    }
  });

  // Behavioural, per category and language: every listed term, used in a
  // sentence, holds the reply under its own category.
  const TERM_CASES = Object.entries(SENSITIVE_TOPIC_TERMS).flatMap(([category, byLang]) =>
    Object.entries(byLang).flatMap(([lang, terms]) =>
      terms.map((raw) => [category, lang, raw.replace(/^=/, '')] as const)));
  it.each(TERM_CASES)('%s/%s: "%s" in a sentence holds under its category', (category, _lang, term) => {
    expect(sensitiveTopicCategories([`Hello, about ${term} please.`])).toContain(category);
  });

  it('every stored term is a fixed point of normalizeForScreen (else it could never match)', () => {
    for (const [cat, byLang] of Object.entries(SENSITIVE_TOPIC_TERMS)) {
      for (const [lang, terms] of Object.entries(byLang)) {
        for (const raw of terms) {
          const term = raw.startsWith('=') ? raw.slice(1) : raw;
          expect(normalizeForScreen(term), `${cat}/${lang}/${raw}`).toBe(term);
          expect(term.length, `${cat}/${lang}/${raw}`).toBeGreaterThan(0);
        }
      }
    }
  });
});

describe('screenReplyForSensitiveTopics', () => {
  const base = { ticketSubject: 'Printer', latestCustomerText: 'It jams', replyContent: 'Which printer?' };
  it('returns not sensitive with no matches for clean text', () => {
    expect(screenReplyForSensitiveTopics(base)).toEqual({ sensitive: false, matched: [] });
  });
  it('returns sensitive and sorted matched categories', () => {
    const r = screenReplyForSensitiveTopics({ ...base, replyContent: 'send your password and bank details' });
    expect(r.sensitive).toBe(true);
    expect(r.matched).toEqual(['credentials', 'payment']);
  });
  it('includes ticketBody when given', () => {
    expect(screenReplyForSensitiveTopics(base).sensitive).toBe(false);
    const r = screenReplyForSensitiveTopics({ ...base, ticketBody: 'please forward my email' });
    expect(r.sensitive).toBe(true);
    expect(r.matched).toContain('mail_forwarding');
  });
  it('runFlaggedSensitive makes it sensitive with whatever matched', () => {
    expect(screenReplyForSensitiveTopics({ ...base, runFlaggedSensitive: true })).toEqual({ sensitive: true, matched: [] });
    const r = screenReplyForSensitiveTopics({ ...base, replyContent: 'your password', runFlaggedSensitive: true });
    expect(r).toEqual({ sensitive: true, matched: ['credentials'] });
  });
});

describe('normalizeForScreen', () => {
  it('removes zero-width and soft-hyphen characters', () => {
    expect(normalizeForScreen('pa\u200B‌‍⁠﻿­ss')).toBe('pass');
  });
  it('applies NFKD and strips combining marks', () => {
    expect(normalizeForScreen('Café Señor Crème')).toBe('cafe senor creme');
    expect(normalizeForScreen('ｐａｓｓ')).toBe('pass');
  });
  it('maps ß to ss and dotless/dotted i to i', () => {
    expect(normalizeForScreen('Straße')).toBe('strasse');
    expect(normalizeForScreen('ISLAK ıslak')).toBe('islak islak');
    expect(normalizeForScreen('İPTAL')).toBe('iptal');
  });
  it('maps curly quotes and backtick to an apostrophe', () => {
    expect(normalizeForScreen('d’accès d‘accès d´accès d`accès')).toBe("d'acces d'acces d'acces d'acces");
  });
  it('collapses whitespace', () => {
    expect(normalizeForScreen('  a \n\t b   c ')).toBe('a b c');
  });
});
