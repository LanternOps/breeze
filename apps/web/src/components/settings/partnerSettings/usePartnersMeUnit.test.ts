import { describe, expect, it } from 'vitest';
import {
  allValidationErrorsShownOnFields,
  buildPartnersMePayload,
  partnersMeValidity,
  securityServerErrorsFrom,
  stateFromPartner,
  tabSnapshots,
  type Partner,
} from './usePartnersMeUnit';
import { PARTNERS_ME_FIXTURE } from './partnersMeFixture';

const fixtureState = () => stateFromPartner(PARTNERS_ME_FIXTURE as unknown as Partner);

describe('partners/me unit', () => {
  it('sends only the edited field, so another administrator\'s sections stay', () => {
    const base = fixtureState();
    expect(buildPartnersMePayload(base, base)).toEqual({});
    expect(buildPartnersMePayload({ ...base, companyName: 'Acme MSP!' }, base)).toEqual({ name: 'Acme MSP!' });
    expect(buildPartnersMePayload({ ...base, timezone: 'Europe/London' }, base)).toEqual({ settings: { timezone: 'Europe/London' } });
  });

  it('sends a changed block complete, because the API replaces it', () => {
    const base = fixtureState();
    const edited = { ...base, contact: { ...base.contact, phone: '123' }, aiBudgets: { ...base.aiBudgets, dailyBudgetCents: 100 } };
    expect(JSON.parse(JSON.stringify(buildPartnersMePayload(edited, base)))).toEqual({
      settings: {
        contact: { name: 'Ada', email: 'ada@example.com', phone: '123', website: 'https://acme.example' },
        aiBudgets: { ...PARTNERS_ME_FIXTURE.settings.aiBudgets, dailyBudgetCents: 100 },
      },
    });
  });

  it('sends security field by field, null for one put back to "not set"', () => {
    const base = { ...fixtureState(), security: { minLength: 12, requireMfa: true, sessionTimeout: 720, ipAllowlist: ['203.0.113.0/24'] } };
    const edited = { ...base, security: { ...base.security, minLength: 14, requireMfa: undefined, ipAllowlist: [] } };
    expect(buildPartnersMePayload(edited, base)).toEqual({
      settings: { security: { minLength: 14, requireMfa: null, ipAllowlist: null } },
    });
  });

  it('keeps unset regional settings unset, and removes a stored one with null', () => {
    const unset = stateFromPartner({ ...PARTNERS_ME_FIXTURE, settings: { timezone: 'UTC' } } as unknown as Partner);
    expect(unset).toMatchObject({ dateFormat: undefined, timeFormat: undefined, language: undefined });
    const base = fixtureState();
    const cleared = { ...base, dateFormat: undefined, timeFormat: undefined, language: undefined };
    expect(buildPartnersMePayload(cleared, base)).toEqual({ settings: { dateFormat: null, timeFormat: null, language: null } });
  });

  it('a value typed and put back leaves its tab clean', () => {
    const base = { ...fixtureState(), address: {}, contact: {} };
    const back = {
      ...base,
      address: { street1: '' },
      contact: { supportPhone: '' },
      security: { ...base.security, maxSessions: undefined },
    };
    expect(tabSnapshots(back)).toEqual(tabSnapshots(base));
    expect(buildPartnersMePayload(back, base)).toEqual({});
  });

  it('a step-up checkbox ticked and unticked again is no change; turning a stored one off is', () => {
    const base = fixtureState();
    const withStepUp = (allowIdpStepUp?: boolean) => ({ ...base, security: { ...base.security, allowIdpStepUp } });
    expect(buildPartnersMePayload(withStepUp(false), withStepUp(undefined))).toEqual({});
    expect(buildPartnersMePayload(withStepUp(false), withStepUp(true))).toEqual({ settings: { security: { allowIdpStepUp: false } } });
  });

  it('omits networkProxy when the partner never chose and sends a null signature when cleared', () => {
    const base = { ...fixtureState(), networkProxy: {} };
    expect(buildPartnersMePayload({ ...base, emailSignature: '   ' }, base)).toEqual({ emailSignature: null });
  });

  it('a loaded state is valid and every tab matches its own baseline', () => {
    const state = fixtureState();
    expect(Object.values(partnersMeValidity(state)).every(v => v!.isValid)).toBe(true);
    expect(tabSnapshots(state)).toEqual(tabSnapshots(fixtureState()));
  });

  it('flags an invalid website, maintenance window and threshold text with their field ids', () => {
    const state = {
      ...fixtureState(),
      contact: { ...fixtureState().contact, website: 'ftp://acme.example' },
      defaults: { maintenanceWindow: 'whenever' },
      aiBudgetsThresholdsRaw: '50,abc',
    };
    const v = partnersMeValidity(state);
    expect(v.company).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'contact-website' });
    expect(v.defaults).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'partner-defaults-maintenance-window' });
    expect(v.aiBudgets).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'partner-ai-budget-thresholds' });
  });

  it('flags an invalid brand colour or logo URL on the branding tab (#11823)', () => {
    const base = fixtureState();
    const bad = { ...base, branding: { primaryColor: 'notacolor', secondaryColor: '#12', logoUrl: 'javascript:alert(1)' } };
    expect(partnersMeValidity(bad).branding).toEqual({
      isValid: false, invalidCount: 3, firstInvalidFieldId: 'partner-branding-primary-color',
    });
    const good = { ...base, branding: { primaryColor: '#2563eb', secondaryColor: '#abc', logoUrl: 'https://cdn.example/l.png' } };
    expect(partnersMeValidity(good).branding?.isValid).toBe(true);
    expect(partnersMeValidity({ ...base, branding: {} }).branding?.isValid).toBe(true);
  });

  it('does not flag a legacy branding value the user has not changed (#11823)', () => {
    const base = { ...fixtureState(), branding: { primaryColor: 'red', logoUrl: 'http://old.example/l.jpg' } };
    expect(partnersMeValidity(base, {}, base).branding?.isValid).toBe(true);
    const edited = { ...base, branding: { ...base.branding, primaryColor: 'blue' } };
    expect(partnersMeValidity(edited, {}, base).branding?.firstInvalidFieldId).toBe('partner-branding-primary-color');
  });

  it('unparseable threshold text makes the AI budgets tab dirty without touching the ladder', () => {
    const base = fixtureState();
    const edited = { ...base, aiBudgetsThresholdsRaw: '50,abc' };
    expect(tabSnapshots(edited).aiBudgets).not.toBe(tabSnapshots(base).aiBudgets);
    expect(buildPartnersMePayload(edited, base)).toEqual({});
  });

  // Approval mode is stored in `aiBudgets` but edited on the AI Approvals tab,
  // so the unsaved-changes marker must land on that tab, not on AI Budgets.
  it('an approval-mode edit dirties the AI Approvals tab, not AI Budgets', () => {
    const base = fixtureState();
    const edited = { ...base, aiBudgets: { ...base.aiBudgets, approvalMode: 'auto_approve' as const } };
    expect(tabSnapshots(edited).aiApprovals).not.toBe(tabSnapshots(base).aiApprovals);
    expect(tabSnapshots(edited).aiBudgets).toBe(tabSnapshots(base).aiBudgets);
    expect(buildPartnersMePayload(edited, base)).toMatchObject({ settings: { aiBudgets: { approvalMode: 'auto_approve' } } });
  });

  // #9666: the threshold box no longer hides behind the AI switch, so bad text
  // blocks Save whatever the switch says (including "not set").
  it.each([{ enabled: false }, {}])('unparseable threshold text blocks Save with aiBudgets %j', (aiBudgets) => {
    const state = { ...fixtureState(), aiBudgets, aiBudgetsThresholdsRaw: 'abc' };
    expect(partnersMeValidity(state).aiBudgets?.isValid).toBe(false);
    expect(tabSnapshots(state).aiBudgets).not.toBe(tabSnapshots({ ...state, aiBudgetsThresholdsRaw: null }).aiBudgets);
  });

  it('flags security limits outside the shared server bounds, first field in form order (#10081)', () => {
    const base = fixtureState();
    const state = { ...base, security: { ...base.security, maxSessions: 0, minLength: 2 } };
    expect(partnersMeValidity(state).security).toEqual({ isValid: false, invalidCount: 2, firstInvalidFieldId: 'partner-security-min-length' });
    expect(partnersMeValidity({ ...base, security: { ...base.security, minLength: 6 } }).security?.isValid).toBe(true);
  });

  it('maps a server 400 on a security limit to its field until the value changes (#10081)', () => {
    const sent = fixtureState();
    const body = {
      error: 'settings.security.minLength: Too small; settings.contact.email: Invalid email',
      details: { formErrors: [], fieldErrors: { 'settings.security.minLength': ['Too small'], 'settings.contact.email': ['Invalid email'] } },
    };
    const errors = securityServerErrorsFrom(body, sent.security);
    expect(errors).toEqual({ minLength: { message: 'Too small', sent: 12 } });
    expect(partnersMeValidity(sent, errors).security).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'partner-security-min-length' });
    const edited = { ...sent, security: { ...sent.security, minLength: 14 } };
    expect(partnersMeValidity(edited, errors).security?.isValid).toBe(true);
    expect(securityServerErrorsFrom({ error: 'boom' }, sent.security)).toEqual({});
    expect(securityServerErrorsFrom(null, sent.security)).toEqual({});
  });

  it('drops the toast details only when every 400 problem is shown on a field (#10081)', () => {
    const sent = { minLength: 4 };
    const body = (fieldErrors: Record<string, string[]>, formErrors: string[] = []) => ({ error: 'x', details: { formErrors, fieldErrors } });
    expect(allValidationErrorsShownOnFields(body({ 'settings.security.minLength': ['Too small'] }), sent, sent)).toBe(true);
    // A problem with no field to show it on keeps the full toast.
    expect(allValidationErrorsShownOnFields(body({ 'settings.security.minLength': ['Too small'], 'settings.contact.email': ['Invalid email'] }), sent, sent)).toBe(false);
    expect(allValidationErrorsShownOnFields(body({ 'settings.security.minLength': ['Too small'] }, ['Unrecognized key']), sent, sent)).toBe(false);
    expect(allValidationErrorsShownOnFields(body({}), sent, sent)).toBe(false);
    expect(allValidationErrorsShownOnFields({ error: 'boom' }, sent, sent)).toBe(false);
    expect(allValidationErrorsShownOnFields({ error: 'x', details: 'nope' }, sent, sent)).toBe(false);
    // Edited while the request was in flight: the field no longer shows the verdict.
    expect(allValidationErrorsShownOnFields(body({ 'settings.security.minLength': ['Too small'] }), sent, { minLength: 9 })).toBe(false);
  });
});

describe('company name', () => {
  it('an emptied name makes the company tab invalid, since the save would leave it out', () => {
    const base = fixtureState();
    expect(partnersMeValidity({ ...base, companyName: '  ' }, {}, base).company).toEqual({
      isValid: false, invalidCount: 1, firstInvalidFieldId: 'company-name',
    });
  });

  it('a partner stored without a name can still save its other settings', () => {
    const base = { ...fixtureState(), companyName: '' };
    expect(partnersMeValidity(base, {}, base).company?.isValid).toBe(true);
  });

  // F8: the server refuses the whole save for one of these, so they are caught on their field first.
  describe('a value the server would refuse', () => {
    const base = () => ({ ...fixtureState(), remoteAccess: {} });
    const firstField = (patch: object, tab: 'defaults' | 'aiBudgets' | 'remoteAccess') => partnersMeValidity({ ...base(), ...patch }, {}, base())[tab];

    it.each([
      [{ monthlyBudgetCents: -1 }, 'partner-ai-budget-monthly-budget'],
      [{ dailyBudgetCents: -100 }, 'partner-ai-budget-daily-budget'],
      [{ maxTurnsPerSession: 201 }, 'partner-ai-budget-max-turns'],
      [{ messagesPerMinutePerUser: 1.5 }, 'partner-ai-budget-messages-per-minute'],
      [{ messagesPerHourPerOrg: 0 }, 'partner-ai-budget-messages-per-hour'],
      [{ toolRateLimitMultiplier: 1000 }, 'partner-ai-budget-tool-rate-limit-multiplier'],
    ])('AI limit %o stops Save on its field', (aiBudgets, field) => {
      expect(firstField({ aiBudgets }, 'aiBudgets')).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: field });
    });

    it('takes the limits the server takes', () => {
      const aiBudgets = { monthlyBudgetCents: 0, maxTurnsPerSession: 200, messagesPerMinutePerUser: 100, messagesPerHourPerOrg: 10000 };
      expect(firstField({ aiBudgets }, 'aiBudgets')?.isValid).toBe(true);
    });

    it.each([0, 1001, 2.5])('%s devices for each link stops Save on its field', (defaultEnrollmentDeviceCount) => {
      expect(firstField({ defaults: { defaultEnrollmentDeviceCount } }, 'defaults'))
        .toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'partner-enrollment-device-count' });
    });

    it('an unfinished remote tool stops Save at its first wrong field', () => {
      const tool = { id: 'p1', name: 'RustDesk', urlTemplate: 'rustdesk://{id}', customFieldKey: 'rustdesk_id', enabled: true };
      expect(firstField({ remoteAccess: { providers: [tool] } }, 'remoteAccess')?.isValid).toBe(true);
      expect(firstField({ remoteAccess: { providers: [tool, { ...tool, id: 'p2', name: ' ', urlTemplate: 'javascript:{id}', customFieldKey: '' }] } }, 'remoteAccess'))
        .toEqual({ isValid: false, invalidCount: 3, firstInvalidFieldId: 'partner-remote-provider-p2-name' });
    });

    it('a stored name or field key of only spaces, which the server takes, stops nothing until it is changed', () => {
      const tool = { id: 'p1', name: ' ', urlTemplate: 'rustdesk://{id}', customFieldKey: '  ', enabled: true };
      const stored = { ...base(), remoteAccess: { providers: [tool] } };
      const check = (providers: object[]) => partnersMeValidity({ ...stored, remoteAccess: { providers } } as typeof stored, {}, stored).remoteAccess;
      expect(check([{ ...tool, enabled: false }])?.isValid).toBe(true);
      expect(check([{ ...tool, name: '   ' }])).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'partner-remote-provider-p1-name' });
      expect(check([{ ...tool, customFieldKey: ' ' }])).toEqual({ isValid: false, invalidCount: 1, firstInvalidFieldId: 'partner-remote-provider-p1-field' });
      expect(check([tool, { ...tool, id: 'p2' }])?.invalidCount).toBe(2);
    });

    it('a wrong value that was already stored does not stop the save of another tab', () => {
      const stored = { ...base(), aiBudgets: { maxTurnsPerSession: 500 }, defaults: { defaultEnrollmentDeviceCount: 5000 }, remoteAccess: { providers: [{ id: 'p', name: '', urlTemplate: '', customFieldKey: '', enabled: true }] } };
      const validity = partnersMeValidity({ ...stored, companyName: 'New' }, {}, stored);
      expect(Object.values(validity).every((v) => v?.isValid)).toBe(true);
    });
  });
});
