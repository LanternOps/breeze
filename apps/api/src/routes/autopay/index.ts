import { Hono } from 'hono';
import { z } from 'zod';
import { PERMISSION_GRANTS as PERMISSIONS } from '@breeze/shared';
import { db,runOutsideDbContext,withSystemDbAccessContext } from '../../db';
import { authMiddleware,requirePermission } from '../../middleware/auth';
import { autopayRequestRecipientResourceDigest } from '../../services/mfaStepUpGrant';
import { requireBillingStepUp } from '../billingStepUp';
import { hasPermission, type UserPermissions } from '../../services/permissions';
import { zValidator } from '../../lib/validation';
import { invoiceActorFrom } from '../invoices/invoices';
import { autopayErrorHandler } from './errors';
import { requireAutopayEnabled } from '../../services/autopay/autopayGate';
import { listAutopayEnrollments } from '../../services/autopay/enrollmentViews';
import { requestAutopay,pauseAutopay,resumeAutopay,turnOffAutopay } from '../../services/autopay/enrollmentService';
export const autopayRoutes=new Hono();
const manage=requirePermission(PERMISSIONS.BILLING_MANAGE.resource,PERMISSIONS.BILLING_MANAGE.action);
for(const path of ['/billing/autopay','/billing/autopay/requests','/orgs/:orgId/autopay']) {
  autopayRoutes.use(path,authMiddleware,manage,requireAutopayEnabled());
}
autopayRoutes.onError(autopayErrorHandler);
const orgParam=z.object({orgId:z.string().uuid()});
const allowed=(actor:ReturnType<typeof invoiceActorFrom>,ids:string[])=>actor.userId!==null&&actor.partnerId!==null&&
  ids.every(id=>actor.accessibleOrgIds===null||actor.accessibleOrgIds.includes(id));
/** The invoice of the last charge is named only to a caller who may open invoices,
 *  so also of a scope that the invoice routes admit. */
const reader=(c:{get:(k:string)=>unknown})=>{
  const perms=c.get('permissions') as UserPermissions|undefined;
  const orgScope=(c.get('auth') as {scope?:string}).scope==='organization';
  return {canReadInvoices:!orgScope&&!!perms&&hasPermission(perms,PERMISSIONS.INVOICES_READ.resource,PERMISSIONS.INVOICES_READ.action)};
};
autopayRoutes.get('/billing/autopay',async c=>{
  const data=await listAutopayEnrollments(invoiceActorFrom(c),undefined,reader(c));
  return c.json({data,notRequestedCount:data.filter(row=>row.status==='not_requested').length});
});
autopayRoutes.post('/billing/autopay/requests',zValidator('json',z.object({
  orgIds:z.array(z.string().uuid()).min(1).max(500),mode:z.enum(['request','reauthorize']).optional(),recipientOverride:z.string().email().max(255).optional(),
  stepUpGrant:z.string().uuid().optional(),
}).strict()),async c=>{
  const actor=invoiceActorFrom(c),{stepUpGrant,...input}=c.req.valid('json');
  if(!allowed(actor,input.orgIds))return c.json({error:'Organization not found'},404);
  const orgIds=[...new Set(input.orgIds)];
  // Sending the authorization link anywhere but the billing contact needs a
  // second-factor confirmation bound to the exact orgs, recipient and mode.
  if(input.recipientOverride!==undefined){
    const resource={orgIds,recipientOverride:input.recipientOverride,...(input.mode?{mode:input.mode}:{})};
    const refusal=await requireBillingStepUp(c,{operation:'autopay_request_recipient',resource,
      resourceDigest:autopayRequestRecipientResourceDigest(resource),grant:stepUpGrant});
    if(refusal)return refusal;
  }
  return c.json(await runOutsideDbContext(()=>withSystemDbAccessContext(()=>requestAutopay(db,actor,{...input,orgIds}))));
});
autopayRoutes.get('/orgs/:orgId/autopay',zValidator('param',orgParam),async c=>{
  const actor=invoiceActorFrom(c),{orgId}=c.req.valid('param');
  if(!allowed(actor,[orgId]))return c.json({error:'Organization not found'},404);
  const [data]=await listAutopayEnrollments(actor,orgId,reader(c));
  return data?c.json(data):c.json({error:'Organization not found'},404);
});
autopayRoutes.patch('/orgs/:orgId/autopay',zValidator('param',orgParam),
  zValidator('json',z.object({action:z.enum(['pause','resume','turn_off'])}).strict()),async c=>{
    const actor=invoiceActorFrom(c),{orgId}=c.req.valid('param');
    if(!allowed(actor,[orgId]))return c.json({error:'Organization not found'},404);
    const action=c.req.valid('json').action;
    await runOutsideDbContext(()=>withSystemDbAccessContext(()=>({pause:pauseAutopay,resume:resumeAutopay,turn_off:turnOffAutopay}[action](db,actor,orgId))));
    return c.json({success:true});
  });
