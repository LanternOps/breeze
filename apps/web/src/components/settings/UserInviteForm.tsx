import { useMemo, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import type { LostAnswer } from '@/lib/useLostAnswer';
import { Dialog } from '../shared/Dialog';
import { HELD_BUTTON, heldBy, LostAnswerFields, LostAnswerNotice } from '../shared/LostAnswerNotice';
import type { AccessOption } from './AccessPicker';
import OrgAccessFields from './OrgAccessFields';
import SiteAccessFields from './SiteAccessFields';
import { useDiscardGuard } from './useDiscardGuard';

const ERROR_ID = 'invite-error';

const createInviteSchema = (t: (key: string) => string) => z
  .object({
    email: z.string().email(t('userInviteForm.validation.email')),
    name: z.string().min(1, t('userInviteForm.validation.nameRequired')).max(255),
    roleId: z.string().min(1, t('userInviteForm.validation.roleRequired')),
    orgAccess: z.enum(['all', 'selected', 'none']).optional(),
    orgIds: z.string().optional(),
    siteAccess: z.enum(['all', 'selected']).optional(),
    siteIds: z.array(z.string()).optional()
  })
  .superRefine((data, ctx) => {
    if (data.orgAccess === 'selected' && !data.orgIds?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['orgIds'],
        message: t('userInviteForm.validation.orgRequired')
      });
    }
    if (data.siteAccess === 'selected' && !data.siteIds?.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['siteIds'],
        message: t('userInviteForm.validation.siteRequired')
      });
    }
  });

export type InviteFormValues = z.infer<ReturnType<typeof createInviteSchema>>;

export type RoleOption = {
  id: string;
  name: string;
  scope: string;
  /** What the role is for, in the words of whoever wrote it. */
  description?: string | null;
};

type UserInviteFormProps = {
  isOpen?: boolean;
  roles?: RoleOption[];
  organizations?: AccessOption[];
  onSubmit?: (values: InviteFormValues) => void | Promise<void>;
  onCancel?: () => void;
  errorMessage?: string;
  /** What the viewer can do about `errorMessage`, shown with it. */
  errorAction?: ReactNode;
  /** After an invitation without an answer (`useLostInvite`). */
  lost?: LostAnswer;
  lostMessages?: ComponentProps<typeof LostAnswerNotice>['messages'];
  submitLabel?: string;
  loading?: boolean;
  title?: string;
  description?: string;
  showOrgAccess?: boolean;
  /** Organization members only: they can be limited to some of the organization's sites. */
  showSiteAccess?: boolean;
  /** Null while the sites are not known. */
  sites?: AccessOption[] | null;
  /** The sites could not be loaded; `onRetrySites` reads them again. */
  sitesFailed?: boolean;
  onRetrySites?: () => void;
};

export default function UserInviteForm({
  isOpen = true,
  roles = [],
  organizations = [],
  onSubmit,
  onCancel,
  errorMessage,
  errorAction,
  lost,
  lostMessages,
  submitLabel,
  loading,
  title,
  description,
  showOrgAccess = false,
  showSiteAccess = false,
  sites = null,
  sitesFailed = false,
  onRetrySites
}: UserInviteFormProps) {
  const { t } = useTranslation('settings');
  const inviteSchema = useMemo(() => createInviteSchema(t), [t]);
  const {
    register,
    handleSubmit,
    getValues,
    watch,
    setValue,
    formState: { errors, isDirty, isSubmitting, submitCount }
  } = useForm<InviteFormValues>({
    resolver: zodResolver(inviteSchema),
    defaultValues: {
      email: '',
      name: '',
      // No preselection: the role list arrives in server (alphabetical) order,
      // so roles[0] was often a billing role. Choosing a role must be a
      // deliberate step; the schema's roleRequired message blocks submit (#10074).
      roleId: '',
      orgAccess: 'all',
      orgIds: '',
      siteAccess: 'all',
      siteIds: []
    }
  });

  const isLoading = useMemo(() => loading ?? isSubmitting, [loading, isSubmitting]);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: isDirty,
    busy: isLoading,
    onClose: () => onCancel?.(),
  });
  const resolvedTitle = title ?? t('userInviteForm.title');
  const resolvedDescription = description ?? t('userInviteForm.description');
  const resolvedSubmitLabel = submitLabel ?? t('userInviteForm.actions.sendInvite');
  const orgAccessValue = watch('orgAccess');
  const orgIdsValue = watch('orgIds');
  const roleIdValue = watch('roleId');
  const roleDescription = roles.find(role => role.id === roleIdValue)?.description?.trim();
  const siteAccessValue = watch('siteAccess');
  const siteIdsValue = watch('siteIds');
  const showOrgSettings = showOrgAccess && orgAccessValue !== undefined;

  const selectedOrgIds = useMemo(
    () => (orgIdsValue ?? '').split(',').map(s => s.trim()).filter(Boolean),
    [orgIdsValue]
  );

  /** Ties the reason to its field; `hint` is the text that is there without one. */
  const refusal = (field: 'name' | 'email' | 'roleId', hint?: string) => ({
    'aria-invalid': errors[field] ? true : undefined,
    'aria-describedby': [errors[field] && `invite-${field}-error`, hint].filter(Boolean).join(' ') || undefined,
  });
  const reason = (field: 'name' | 'email' | 'roleId') =>
    errors[field] && <p id={`invite-${field}-error`} role="alert" className="text-sm text-destructive">{errors[field].message}</p>;

  return (
    <>
    <Dialog
      open={isOpen}
      onClose={requestClose}
      title={resolvedTitle}
      labelledBy="invite-title"
      alignTop
      dismissOnBackdrop={false}
      className="my-auto p-6"
    >
      <div data-testid="invite-user-modal">
        <div className="space-y-1">
          <h2 id="invite-title" className="text-lg font-semibold">{resolvedTitle}</h2>
          <p className="text-sm text-muted-foreground">{resolvedDescription}</p>
        </div>

        {/* noValidate: the browser would name its own reason first, and only for the address. */}
        <form
          noValidate
          onSubmit={handleSubmit(async values => {
            await onSubmit?.(values);
          }, refused => {
            // The two choices are no registered fields, so the form library moves no focus to them.
            const names = Object.keys(refused);
            if (names.length !== 1) return;
            if (names[0] === 'orgIds') document.getElementById('invite-org-search')?.focus();
            if (names[0] === 'siteIds') document.getElementById('invite-site-search')?.focus();
          })}
          className="mt-6 space-y-5"
        >
          <LostAnswerFields lost={lost} content={getValues} noticeId={ERROR_ID} className="space-y-5">
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <label htmlFor="invite-name" className="text-sm font-medium">
                {t('common:labels.name')}
              </label>
              <input
                id="invite-name"
                data-testid="invite-name-input"
                type="text"
                autoComplete="name"
                placeholder={t('userInviteForm.placeholders.name')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...refusal('name')}
                {...register('name')}
              />
              {reason('name')}
            </div>

            <div className="space-y-2">
              <label htmlFor="invite-email" className="text-sm font-medium">
                {t('userInviteForm.fields.email')}
              </label>
              <input
                id="invite-email"
                data-testid="invite-email-input"
                type="email"
                autoComplete="email"
                placeholder={t('userInviteForm.placeholders.email')}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...refusal('email')}
                {...register('email')}
              />
              {reason('email')}
            </div>
          </div>

          <div className="space-y-2">
            <label htmlFor="invite-role" className="text-sm font-medium">
              {t('userInviteForm.fields.role')}
            </label>
            <div>
              <select
                id="invite-role"
                data-testid="invite-role-select"
                {...refusal('roleId', roleDescription ? 'invite-role-description' : undefined)}
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                {...register('roleId')}
              >
                <option value="" disabled>
                  {t('userInviteForm.placeholders.role')}
                </option>
                {roles.map(role => (
                  <option key={role.id} value={role.id}>
                    {role.name}
                  </option>
                ))}
              </select>
              {/* In the page before its text, so that a screen reader reads each change. */}
              <div aria-live="polite" data-testid="invite-role-description-live">
                {roleDescription && (
                  <p
                    id="invite-role-description"
                    data-testid="invite-role-description"
                    className="mt-2 break-words text-xs text-muted-foreground"
                  >
                    {roleDescription}
                  </p>
                )}
              </div>
            </div>
            {reason('roleId')}
          </div>

          {showOrgSettings && (
            <OrgAccessFields
              idPrefix="invite"
              orgAccess={orgAccessValue ?? 'all'}
              orgIds={selectedOrgIds}
              organizations={organizations}
              onChange={(access, ids) => {
                if (access !== orgAccessValue) {
                  setValue('orgAccess', access, { shouldDirty: true });
                }
                if (ids !== selectedOrgIds) {
                  setValue('orgIds', ids.join(','), { shouldValidate: true, shouldDirty: true });
                }
              }}
              orgIdsError={errors.orgIds?.message}
              refusals={submitCount}
            />
          )}

          {showSiteAccess && (
            <SiteAccessFields
              idPrefix="invite"
              siteAccess={siteAccessValue ?? 'all'}
              siteIds={siteIdsValue ?? []}
              sites={sites}
              failed={sitesFailed}
              onRetry={onRetrySites}
              onChange={(access, ids) => {
                if (access !== siteAccessValue) {
                  setValue('siteAccess', access, { shouldDirty: true });
                }
                if (ids !== siteIdsValue) {
                  setValue('siteIds', ids, { shouldValidate: true, shouldDirty: true });
                }
              }}
              siteIdsError={errors.siteIds?.message}
              refusals={submitCount}
            />
          )}

          </LostAnswerFields>

          {lost?.state ? (
            <LostAnswerNotice lost={lost} id={ERROR_ID} testId="invite-error" retryTestId="invite-look-again" messages={lostMessages} />
          ) : errorMessage && (
            <div id={ERROR_ID} role="alert" data-testid="invite-error" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {errorMessage}
              {errorAction}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3">
            <button
              type="button"
              data-testid="invite-cancel"
              onClick={() => onCancel?.()}
              disabled={isLoading}
              className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="submit"
              data-testid="invite-submit"
              disabled={isLoading}
              {...(lost && heldBy(lost, ERROR_ID))}
              className={`inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60 ${HELD_BUTTON}`}
            >
              {isLoading ? t('userInviteForm.actions.sending') : resolvedSubmitLabel}
            </button>
          </div>
        </form>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
