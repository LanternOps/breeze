/**
 * An archived agreement template comes back with everything that archiving
 * blocked: new versions (authored and uploaded), use in a quote or a signature
 * request, and its place in the default list.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import type { AuthContext } from '../../middleware/auth';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  archiveTemplate,
  assertTemplateVersionUsable,
  createDraftVersion,
  createUploadedVersion,
  listTemplates,
  restoreTemplate,
} from '../../services/contractTemplateService';
import { createOrganization, createPartner, createUser } from './db-utils';
import { seedPublishedTemplate } from './agreementRequestsFixtures';

async function seed() {
  const { partner, org, user } = await withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const user = await createUser({ partnerId: partner.id });
    return { partner, org, user };
  });
  const template = await seedPublishedTemplate(partner.id);
  const auth = {
    user: { id: user.id, email: user.email, name: 'Tech', isPlatformAdmin: false },
    token: {},
    scope: 'partner',
    partnerId: partner.id,
    orgId: null,
    partnerOrgAccess: 'all',
    accessibleOrgIds: [org.id],
    canAccessOrg: (id: string) => id === org.id,
    orgCondition: () => undefined,
  } as unknown as AuthContext;
  const ctx: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], userId: user.id,
  };
  return { partner, org, auth, template, run: <T,>(fn: () => Promise<T>) => withDbAccessContext(ctx, fn) };
}

describe('restoreTemplate', () => {
  it('gives back everything that archiving blocked', async () => {
    const { partner, org, auth, template, run } = await seed();
    const { templateId, versionId } = template;
    const doc = await PDFDocument.create();
    doc.addPage();
    const pdf = { data: Buffer.from(await doc.save()), mime: 'application/pdf' };
    const draft = () => run(() => createDraftVersion(auth, templateId, { bodyHtml: '<p>Next</p>' }));
    const upload = () => run(() => createUploadedVersion(auth, templateId, pdf));
    const use = () => run(() => assertTemplateVersionUsable(
      { templateId, templateVersionId: versionId }, { orgId: org.id, partnerId: partner.id },
    ));
    const listed = async () => (await run(() => listTemplates(auth, {}))).some((row) => row.id === templateId);

    await run(() => archiveTemplate(auth, templateId));
    await expect(draft()).rejects.toMatchObject({ status: 409, code: 'TEMPLATE_ARCHIVED' });
    await expect(upload()).rejects.toMatchObject({ status: 409, code: 'TEMPLATE_ARCHIVED' });
    await expect(use()).rejects.toMatchObject({ status: 422, code: 'TEMPLATE_ARCHIVED' });
    expect(await listed()).toBe(false);

    await run(() => restoreTemplate(auth, templateId));
    expect(await draft()).toMatchObject({ versionNumber: 2, status: 'draft' });
    expect(await upload()).toMatchObject({ versionNumber: 3, sourceType: 'uploaded' });
    await expect(use()).resolves.toBeUndefined();
    expect(await listed()).toBe(true);
  });

  it('refuses a template that is not archived, also the second of two restores', async () => {
    const { auth, template, run } = await seed();
    const restore = () => run(() => restoreTemplate(auth, template.templateId));
    await expect(restore()).rejects.toMatchObject({ status: 409, code: 'TEMPLATE_NOT_ARCHIVED' });
    await run(() => archiveTemplate(auth, template.templateId));
    await restore();
    await expect(restore()).rejects.toMatchObject({ status: 409, code: 'TEMPLATE_NOT_ARCHIVED' });
  });

  it('does not find the template of another partner', async () => {
    const mine = await seed();
    const other = await seed();
    await other.run(() => archiveTemplate(other.auth, other.template.templateId));
    await expect(mine.run(() => restoreTemplate(mine.auth, other.template.templateId)))
      .rejects.toMatchObject({ status: 404, code: 'TEMPLATE_NOT_FOUND' });
  });
});
