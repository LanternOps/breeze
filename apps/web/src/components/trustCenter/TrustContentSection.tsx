import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TRUST_INTRO_MAX_CHARS } from '@breeze/shared';
import RichTextEditor from '@/components/common/RichTextEditor';
import { getTrustPage, updateTrustPage, type TrustPageDraft, type TrustSectionProps } from '@/lib/api/trustPage';
import { formatNumber } from '@/lib/i18n/format';
import { handleActionError, runAction } from '@/lib/runAction';
import {
  changedFields, htmlAsText, openConflicts, quietWhenStale, saveTrustDraft, useTrustDraft, type SameField,
} from './trustDraft';
import { TrustConflictChoice, TrustTakenOver, useSaveOutcomeToast } from './TrustDraftNotices';
import { InheritanceBadge } from './trustInheritance';

/** Where the page's intro comes from: inherited (null), explicitly none (''), or its own HTML. */
type IntroMode = 'template' | 'none' | 'custom';
const INTRO_MODES: IntroMode[] = ['template', 'none', 'custom'];

function introModeOf(pageIntro: string | null): IntroMode {
  if (pageIntro === null) return 'template';
  return pageIntro === '' ? 'none' : 'custom';
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isHttpsUrl(v: string): boolean {
  try {
    return new URL(v).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The editor emits `<p></p>` for an empty document; that is "no intro". */
function isEmptyHtml(html: string): boolean {
  return html.replace(/<[^>]*>/g, '').trim() === '' && !/<(img|table|hr)\b/i.test(html);
}

interface ContentValues {
  /** `html` is null while the page has no text of its own: "Custom" then starts from the inherited intro. */
  intro: { mode: IntroMode; html: string | null };
  email: string;
  website: string;
}
type ContentField = keyof ContentValues;
const FIELDS: ContentField[] = ['intro', 'email', 'website'];

const contentOf = (page: TrustPageDraft): ContentValues => ({
  intro: { mode: introModeOf(page.introHtml), html: page.introHtml },
  email: page.securityContactEmail ?? '',
  website: page.websiteUrl ?? '',
});

const blankToNull = (v: string): string | null => (v.trim() === '' ? null : v.trim());

/**
 * "Use the partner template intro" = null (inherit). "No intro" and an emptied custom editor are the page's
 * explicit '' — never null, which would let a template intro reappear on a page that cleared it.
 */
const introPayload = ({ mode, html }: ContentValues['intro']): string | null =>
  mode === 'template' ? null : mode === 'none' || isEmptyHtml(html ?? '') ? '' : html;

/** What one field looks like in the PUT body. */
const wire = {
  intro: (v: ContentValues) => introPayload(v.intro),
  email: (v: ContentValues) => blankToNull(v.email),
  website: (v: ContentValues) => blankToNull(v.website),
};
const sameContent: SameField<ContentValues> = (key, a, b) => wire[key](a) === wire[key](b);

export default function TrustContentSection({ orgId, orgFetch, state, canWrite, onReload }: TrustSectionProps) {
  const page = state.page;
  const { t } = useTranslation('organizations');
  const tr = useCallback(
    (key: string, vars?: Record<string, unknown>) => t(/* i18n-dynamic */ `orgRecord.trust.${key}`, vars ?? {}),
    [t],
  );
  const { t: tc } = useTranslation('trustCenter');
  // The mode follows the page's OWN column (null = inherit, '' = no intro); "Custom" starts from the effective
  // intro so a publisher can edit the inherited one (W02g).
  const draft = useTrustDraft(sameContent, () => ({ values: contentOf(page), revision: page.publicationRevision }));
  useEffect(() => { draft.merge(contentOf(page), page.publicationRevision); }, [draft, page]);
  const current = draft.get()!;
  const { intro: { mode, html: introHtml }, email, website } = current.values;
  const introSource = state.effective.sources.introHtml;
  const inheritedIntro = introSource === 'page' ? null : state.effective.values.introHtml;
  const intro = introHtml ?? '';
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [askedBySave, setAskedBySave] = useState(false);
  const tellOutcome = useSaveOutcomeToast(tr('sections.contentHeading'));
  const section = useRef<HTMLElement>(null);

  const emailTrim = email.trim();
  const websiteTrim = website.trim();
  const emailInvalid = emailTrim !== '' && !EMAIL_RE.test(emailTrim);
  const websiteInvalid = websiteTrim !== '' && !isHttpsUrl(websiteTrim);
  // What the server counts: the text as it is sent, its formatting included.
  const introLength = introPayload(current.values.intro)?.length ?? 0;
  const introTooLong = mode === 'custom' && introLength > TRUST_INTRO_MAX_CHARS;
  const invalid = emailInvalid || websiteInvalid || introTooLong;
  const changed = changedFields(current, sameContent);
  const conflicts = openConflicts(current, sameContent);
  const fieldLabel: Record<ContentField, string> = {
    intro: tr('content.introLabel'), email: tr('content.contactLabel'), website: tr('content.websiteLabel'),
  };

  const save = async () => {
    if (!canWrite || invalid || changed.length === 0 || conflicts.length > 0 || saving.current) return;
    saving.current = true;
    setBusy(true);
    setAskedBySave(false);
    try {
      const outcome = await saveTrustDraft<ContentValues>({
        draft,
        same: sameContent,
        keys: changed,
        send: async (sent, expectedRevision) => {
          const all = { ...current.values, ...sent };
          const saved = await runAction({
            request: () => updateTrustPage(orgFetch, orgId, {
              ...('intro' in sent ? { introHtml: wire.intro(all) } : {}),
              ...('email' in sent ? { securityContactEmail: wire.email(all) } : {}),
              ...('website' in sent ? { websiteUrl: wire.website(all) } : {}),
              expectedRevision,
            }),
            parseSuccess: (d) => (d as { data?: { page?: TrustPageDraft } } | null)?.data?.page,
            successMessage: tr('content.saved'),
            errorFallback: tr('content.saveFailed'),
            friendly: (code) => ({ INTRO_TOO_LONG: tr('errors.introTooLong') } as Record<string, string>)[code],
            suppressErrorToast: quietWhenStale,
          });
          return saved ? { values: contentOf(saved), revision: saved.publicationRevision } : null;
        },
        reread: async () => {
          const fresh = (await getTrustPage(orgFetch, orgId)).page;
          return { values: contentOf(fresh), revision: fresh.publicationRevision };
        },
      });
      if (outcome === 'conflict') setAskedBySave(true);
      tellOutcome(outcome, tr('content.saved'));
      if (outcome !== 'unread') await onReload();
    } catch (err) {
      handleActionError(err, tr('content.saveFailed'));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  /** After a choice the box is gone: the focus goes to the field it was about. */
  const choose = (field: ContentField, take: 'useSaved' | 'keepMine') => {
    draft[take](field);
    section.current?.querySelector<HTMLElement>(
      field === 'intro' ? 'input[name="trust-content-intro-mode"]:checked' : `[data-field="${field}"]`,
    )?.focus();
  };
  const describe = (field: ContentField, v: ContentValues): string => {
    if (field !== 'intro') return wire[field](v) ?? tc('conflict.empty');
    const payload = wire.intro(v);
    if (payload === null) return tr('inheritance.intro.template');
    return payload === '' ? tr('inheritance.intro.none') : htmlAsText(payload) || tr('inheritance.intro.custom');
  };
  const conflictBox = (field: ContentField) => conflicts.includes(field) && (
    <TrustConflictChoice
      field={fieldLabel[field]}
      saved={describe(field, current.base)}
      own={describe(field, current.values)}
      onUseSaved={() => choose(field, 'useSaved')}
      onKeepMine={() => choose(field, 'keepMine')}
      disabled={!canWrite || busy}
      focus={askedBySave && conflicts[0] === field}
      testId={`trust-content-conflict-${field}`}
    />
  );

  return (
    <section ref={section} className="space-y-4 rounded-lg border bg-card p-4" data-testid="trust-content-section">
      <h3 className="text-base font-semibold">{tr('sections.contentHeading')}</h3>
      <TrustTakenOver fields={FIELDS.filter((f) => current.takenOver.includes(f)).map((f) => fieldLabel[f])} testId="trust-content-taken-over" />

      {/* `inert` removes the editor from focus/typing; pointer-events alone would not. */}
      <div className={canWrite ? '' : 'opacity-60'} aria-disabled={!canWrite} inert={!canWrite} data-testid="trust-content-intro-wrap">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium" id="trust-content-intro-label">{tr('content.introLabel')}</span>
          <InheritanceBadge source={introSource} testId="trust-inheritance-introHtml" />
        </div>
        <div role="radiogroup" aria-labelledby="trust-content-intro-label" className="mb-2 flex flex-wrap gap-3 text-sm">
          {INTRO_MODES.map((m) => (
            <label key={m} className="inline-flex items-center gap-1.5">
              <input
                type="radio"
                name="trust-content-intro-mode"
                value={m}
                checked={mode === m}
                disabled={!canWrite}
                onChange={() => draft.edit((v) => ({ intro: { mode: m, html: v.intro.html ?? (m === 'custom' ? state.effective.values.introHtml ?? '' : null) } }))}
                data-testid={`trust-content-intro-mode-${m}`}
              />
              {tr(`inheritance.intro.${m}`)}
            </label>
          ))}
        </div>
        {mode === 'template' && (inheritedIntro ? (
          // The inherited intro, read-only: `inert` keeps the editor out of focus and typing.
          <div className="opacity-70" inert data-testid="trust-content-intro-inherited-wrap">
            <RichTextEditor value={inheritedIntro} onChange={() => {}} ariaLabel={tr('content.introLabel')} testId="trust-content-intro-inherited" />
          </div>
        ) : introSource !== 'page' ? (
          <p className="text-xs text-muted-foreground" data-testid="trust-content-intro-inherited-empty">{tr('inheritance.intro.inheritedEmpty')}</p>
        ) : (
          // The page's own intro is what the editor knows; the inherited one is resolved server-side after the save.
          <p className="text-xs text-muted-foreground" data-testid="trust-content-intro-inherited-after-save">{tr('inheritance.intro.inheritedAfterSave')}</p>
        ))}
        {mode === 'custom' && (
          <>
            <RichTextEditor value={intro} onChange={(html) => draft.edit({ intro: { mode: 'custom', html } })} ariaLabel={tr('content.introLabel')} testId="trust-content-intro" />
            <div
              className={`mt-1 text-xs ${introLength > TRUST_INTRO_MAX_CHARS ? 'text-destructive' : 'text-muted-foreground'}`}
              data-testid="trust-content-counter"
            >
              {tr('content.introCount', { used: formatNumber(introLength), max: formatNumber(TRUST_INTRO_MAX_CHARS) })}
            </div>
            {introTooLong && <p className="mt-1 text-xs text-destructive" data-testid="trust-content-intro-error">{tr('errors.introTooLong')}</p>}
          </>
        )}
      </div>
      {conflictBox('intro')}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="font-medium">{tr('content.contactLabel')}</span>
          <input
            type="email"
            value={email}
            disabled={!canWrite}
            data-field="email"
            onChange={(e) => draft.edit({ email: e.target.value })}
            className="mt-1 w-full rounded-md border bg-background px-3 py-2 disabled:opacity-60"
            data-testid="trust-content-contact"
          />
          {emailInvalid && <span className="text-xs text-destructive" data-testid="trust-content-contact-error">{tr('content.contactInvalid')}</span>}
        </label>
        <label className="block text-sm">
          <span className="font-medium">{tr('content.websiteLabel')}</span>
          <input
            type="url"
            value={website}
            disabled={!canWrite}
            placeholder="https://"
            data-field="website"
            onChange={(e) => draft.edit({ website: e.target.value })}
            className="mt-1 w-full rounded-md border bg-background px-3 py-2 disabled:opacity-60"
            data-testid="trust-content-website"
          />
          {websiteInvalid && <span className="text-xs text-destructive" data-testid="trust-content-website-error">{tr('content.websiteInvalid')}</span>}
        </label>
      </div>
      {conflictBox('email')}
      {conflictBox('website')}

      <button
        type="button"
        disabled={!canWrite || invalid || busy || changed.length === 0 || conflicts.length > 0}
        onClick={() => void save()}
        className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
        data-testid="trust-content-save"
      >
        {tr('content.save')}
      </button>
    </section>
  );
}
