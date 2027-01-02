import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ReadOnlyNote, useMayChange } from './PermissionFieldset';
import { handleActionError, runAction } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { useUnsavedForm } from './unsavedForms';
import '@/lib/i18n';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

const LINE_MIN = 20;
const LINE_MAX = 250;

/** Same rules the API enforces: one plain sentence, no links, no template tokens. */
export function isValidDisclosureLine(line: string): boolean {
  return (
    line.length >= LINE_MIN &&
    line.length <= LINE_MAX &&
    !/[\r\n]/.test(line) &&
    !/https?:\/\//i.test(line) &&
    !/www\./i.test(line) &&
    !line.includes('{{')
  );
}

/** GET /ticket-config -> aiReplies.line (null = default wording). */
async function fetchAiReplyLine(): Promise<string | null> {
  const res = await fetchWithAuth('/ticket-config');
  if (!res.ok) throw new Error(`ticket-config load failed: ${res.status}`);
  const body = (await res.json()) as { data?: { aiReplies?: { line?: string | null } } };
  return body.data?.aiReplies?.line ?? null;
}

export default function AiReplyDisclosureCard() {
  const { t } = useTranslation('settings');
  const mayChange = useMayChange('organizations', 'write', { partnerWide: true });
  const saveError = t('ticketing.aiReplyDisclosure.saveError');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState('');
  const [savedLine, setSavedLine] = useState('');
  const [invalid, setInvalid] = useState(false);
  useUnsavedForm(draft.trim() !== savedLine);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const line = (await fetchAiReplyLine()) ?? '';
      setDraft(line);
      setSavedLine(line.trim());
    } catch {
      setError(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(async () => {
    const value = draft.trim();
    if (value !== '' && !isValidDisclosureLine(value)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setSaving(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/orgs/partners/me', {
            method: 'PATCH',
            body: JSON.stringify({ settings: { ticketing: { aiReplies: { line: value === '' ? null : value } } } }),
          }),
        errorFallback: saveError,
        successMessage: t('ticketing.aiReplyDisclosure.saved'),
        onUnauthorized: UNAUTHORIZED,
      });
      setDraft(value);
      setSavedLine(value);
    } catch (err) {
      handleActionError(err, saveError);
    } finally {
      setSaving(false);
    }
  }, [draft, saveError, t]);

  if (loading) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="ai-reply-disclosure-loading">
        {t('common:states.loading')}
      </p>
    );
  }
  if (error) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="ai-reply-disclosure-error-state">
        {t('ticketing.aiReplyDisclosure.loadFailed')}{' '}
        <button type="button" onClick={() => void load()} className="underline hover:text-foreground">
          {t('common:actions.retry')}
        </button>
      </p>
    );
  }

  return (
    <section className="max-w-3xl rounded-lg border p-4" data-testid="ai-reply-disclosure-card">
      <h2 className="mb-1 text-sm font-semibold">{t('ticketing.aiReplyDisclosure.title')}</h2>
      <p className="mb-3 text-xs text-muted-foreground">{t('ticketing.aiReplyDisclosure.description')}</p>
      <ReadOnlyNote allowed={mayChange} className="mb-3" />
      <label className="text-xs font-medium" htmlFor="ai-reply-disclosure-line">
        {t('ticketing.aiReplyDisclosure.label')}
      </label>
      <div className="mt-1 flex items-center gap-2">
        <span className="whitespace-nowrap text-sm text-muted-foreground" data-testid="ai-reply-disclosure-prefix">
          {t('ticketing.aiReplyDisclosure.lockedPrefix')}
        </span>
        <input
          id="ai-reply-disclosure-line"
          type="text"
          maxLength={LINE_MAX + 50}
          value={draft}
          disabled={!mayChange || saving}
          placeholder={t('ticketing.aiReplyDisclosure.placeholder')}
          onChange={(e) => {
            setDraft(e.target.value);
            setInvalid(false);
          }}
          className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
          data-testid="ai-reply-disclosure-line"
        />
      </div>
      {invalid && (
        <p role="alert" className="mt-1 text-xs text-destructive" data-testid="ai-reply-disclosure-error">
          {t('ticketing.aiReplyDisclosure.invalid')}
        </p>
      )}
      <p className="mt-2 text-xs text-muted-foreground">{t('ticketing.aiReplyDisclosure.orgNote')}</p>
      <div className="mt-3">
        <button
          type="button"
          onClick={() => void save()}
          disabled={!mayChange || saving}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          data-testid="ai-reply-disclosure-save"
        >
          {t('ticketing.aiReplyDisclosure.save')}
        </button>
      </div>
    </section>
  );
}
