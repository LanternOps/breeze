import '../../__tests__/integration/setup';
import {beforeEach,describe,expect,it,vi} from 'vitest';
import {eq} from 'drizzle-orm';
import {db,withSystemDbAccessContext} from '../../db';
import {partners,stripeConnectAccounts,orgAutopayEnrollments,orgAutopayConsents} from '../../db/schema';
import {autopaySetupAttempts} from '../../db/schema/autopaySetupAttempts';
import {createPartner,createOrganization} from '../../__tests__/integration/db-utils';
import {createAutopaySetupSession} from './setupSession';
import {completeAutopaySetup} from './setupCompletion';
import {buildAutopayDisclosure,withAcceptedAutopayDisclosure} from './consentText';
import {mintBillingLinkToken} from './linkTokens';

// A one-shot hook into the partner switch check, which a setup call reads once more after its
// session is stored and before it checks for another browser: it pins the middle order below.
const gateHook=vi.hoisted(()=>({next:null as null|(()=>Promise<void>)}));
vi.mock('./autopayGate',async importOriginal=>{
  const real=await importOriginal<typeof import('./autopayGate')>();
  return {...real,isAutopayEnabledForPartner:async(...args:Parameters<typeof real.isAutopayEnabledForPartner>)=>{
    const hook=gateHook.next;gateHook.next=null;
    if(hook)await hook();
    return real.isAutopayEnabledForPartner(...args);
  }};
});
vi.mock('./staffNotifications',()=>({notifyAutopayStaff:vi.fn(),enqueueAutopayStaffNotifications:vi.fn(),sendAutopayStaffEmail:vi.fn()}));
// A provider double with Stripe's idempotency: one Checkout Session per idempotency key, and a
// second request with a key whose first request is still in flight is refused with a 409.
type Session={id:string;url:string;setup_intent:string;metadata:Record<string,string>};
const provider=vi.hoisted(()=>({sessions:new Map<string,Session>(),keys:[] as string[],expired:[] as string[],
  inFlight:new Set<string>(),createDelayMs:0,beforeCreate:null as null|((key:string)=>Promise<void>)}));
vi.mock('../partnerStripe',()=>({getPartnerStripeClient:vi.fn(async()=>({stripeAccountId:'acct_reuse',stripe:{
  customers:{retrieve:async()=>({id:'cus_reuse',email:'billing@example.test'}),update:async()=>({})},
  checkout:{sessions:{create:async(params:{metadata:Record<string,string>},options:{idempotencyKey:string})=>{
    const key=options.idempotencyKey;
    provider.keys.push(key);
    if(provider.inFlight.has(key))throw Object.assign(new Error('There is currently another in-progress request using this Idempotent Key.'),
      {type:'StripeAPIError',statusCode:409,code:'idempotency_key_in_use'});
    if(!provider.sessions.has(key)){
      provider.inFlight.add(key);
      try{
        await provider.beforeCreate?.(key);
        if(provider.createDelayMs)await new Promise(resolve=>setTimeout(resolve,provider.createDelayMs));
        const n=provider.sessions.size+1;
        provider.sessions.set(key,{id:`cs_reuse_${n}`,url:`https://checkout.example.test/${n}`,setup_intent:`seti_reuse_${n}`,metadata:params.metadata});
      }finally{provider.inFlight.delete(key);}
    }
    return provider.sessions.get(key);
  },expire:async(id:string)=>{provider.expired.push(id);return {id,status:'expired'};},
  retrieve:async(id:string)=>{
    const session=[...provider.sessions.values()].find(candidate=>candidate.id===id)!;
    return {id,mode:'setup',status:provider.expired.includes(id)?'expired':'complete',customer:'cus_reuse',setup_intent:session.setup_intent};
  }}},
  setupIntents:{retrieve:async(id:string)=>{
    const session=[...provider.sessions.values()].find(candidate=>candidate.setup_intent===id)!;
    return {id,customer:'cus_reuse',status:'succeeded',payment_method:'pm_reuse',mandate:null,metadata:session.metadata};
  }},
  paymentMethods:{retrieve:async()=>({id:'pm_reuse',type:'card',customer:'cus_reuse',card:{brand:'visa',last4:'4242',exp_month:12,exp_year:2099,funding:'debit',country:'US',wallet:null,networks:{available:['visa'],preferred:null}}})},
}}))}));

beforeEach(()=>{provider.sessions.clear();provider.keys.length=0;provider.expired.length=0;provider.inFlight.clear();
  provider.createDelayMs=0;provider.beforeCreate=null;gateHook.next=null;});

async function fixture(){
  const partner=await createPartner(),org=await createOrganization({partnerId:partner.id});
  return withSystemDbAccessContext(async()=>{
    await db.update(partners).set({autopayEnabled:true}).where(eq(partners.id,partner.id));
    const [connection]=await db.insert(stripeConnectAccounts).values({partnerId:partner.id,stripeAccountId:'acct_reuse',apiKey:'enc:synthetic',
      keyLast4:'test',accountCountry:'US',autopayCapabilitiesCheckedAt:new Date(),autopayMissingPermissions:[]}).returning();
    const [enrollment]=await db.insert(orgAutopayEnrollments).values({orgId:org.id,partnerId:partner.id,stripeConnectionId:connection!.id,
      stripeAccountId:'acct_reuse',stripeCustomerId:'cus_reuse'}).returning();
    const link=await mintBillingLinkToken(db,{orgId:org.id,enrollmentId:enrollment!.id,generation:enrollment!.generation,purpose:'enroll',ttlDays:3});
    return {orgId:org.id,partnerId:partner.id,tokenId:link.id};
  });
}
type Caller={ip:string|null;userAgent:string|null};
const browserA:Caller={ip:'198.51.100.10',userAgent:'Synthetic Browser A'};
const browserB:Caller={ip:'198.51.100.20',userAgent:'Synthetic Browser B'};
async function open(f:{orgId:string;tokenId:string},methodType:'card'|'us_bank_account'='card',caller:Caller={ip:null,userAgent:null},
  limiter:{setupLimiterUnavailable?:true}={}){
  const disclosure=await withSystemDbAccessContext(()=>buildAutopayDisclosure(db,f.orgId,methodType));
  return withAcceptedAutopayDisclosure(disclosure.hash,()=>createAutopaySetupSession({orgId:f.orgId,tokenId:f.tokenId,methodType,
    consentAccepted:true,returnTo:'public',contactEmail:'billing@example.test',...caller,...limiter}));
}
const attemptsFor=(orgId:string)=>withSystemDbAccessContext(()=>db.select().from(autopaySetupAttempts).where(eq(autopaySetupAttempts.orgId,orgId)));
const openSessions=()=>[...provider.sessions.values()].filter(session=>!provider.expired.includes(session.id));

it('ten setup calls for one link open one attempt and one Checkout Session',async()=>{
  const f=await fixture();
  const results=await Promise.all(Array.from({length:10},()=>open(f)));
  expect(new Set(results.map(r=>r.url)).size).toBe(1);
  expect(await attemptsFor(f.orgId)).toHaveLength(1);
  expect(new Set(provider.keys).size).toBe(1);
  expect(provider.sessions.size).toBe(1);
});

it('opens a new attempt for another method, after the open one finished, and once it is too old to resume',async()=>{
  const f=await fixture();
  const card=await open(f);
  const bank=await open(f,'us_bank_account');
  expect(bank.url).not.toBe(card.url);
  // The bank attempt is now the newest: going back to card must not resume the older card attempt.
  const cardAgain=await open(f);
  expect(cardAgain.url).not.toBe(card.url);
  expect(await attemptsFor(f.orgId)).toHaveLength(3);
  const [newest]=(await attemptsFor(f.orgId)).sort((a,b)=>b.ordinal-a.ordinal);
  await withSystemDbAccessContext(()=>db.update(autopaySetupAttempts).set({outcome:'failed',completedAt:new Date()}).where(eq(autopaySetupAttempts.id,newest!.id)));
  expect((await open(f)).url).not.toBe(cardAgain.url);
  expect(await attemptsFor(f.orgId)).toHaveLength(4);
  // A day later the provider no longer replays the same session, so a new attempt opens.
  vi.useFakeTimers({toFake:['Date']});
  try { vi.setSystemTime(Date.now()+24*3_600_000); await open(f); } finally { vi.useRealTimers(); }
  expect(await attemptsFor(f.orgId)).toHaveLength(5);
});

it('the same browser twice resumes its attempt and session',async()=>{
  const f=await fixture();
  const first=await open(f,'card',browserA),second=await open(f,'card',browserA);
  expect(second.url).toBe(first.url);
  expect(await attemptsFor(f.orgId)).toHaveLength(1);
  expect(provider.expired).toEqual([]);
});

it('a second browser on the same link gets its own attempt and the first session is expired',async()=>{
  const f=await fixture();
  const first=await open(f,'card',browserA);
  const second=await open(f,'card',browserB);
  expect(second.url).not.toBe(first.url);
  const attempts=(await attemptsFor(f.orgId)).sort((a,b)=>a.ordinal-b.ordinal);
  expect(attempts).toHaveLength(2);
  expect(attempts.map(attempt=>attempt.consentSnapshot)).toMatchObject([
    {ip:browserA.ip,userAgent:browserA.userAgent},{ip:browserB.ip,userAgent:browserB.userAgent}]);
  expect(provider.expired).toEqual([attempts[0]!.checkoutSessionId]);
  expect(openSessions().map(session=>session.url)).toEqual([second.url]);
  // The first browser coming back starts over again rather than reviving its expired page.
  const again=await open(f,'card',browserA);
  expect(again.url).not.toBe(first.url);
  expect(openSessions().map(session=>session.url)).toEqual([again.url]);
});

it('the completed mandate records the browser that completed it',async()=>{
  const f=await fixture();
  await open(f,'card',browserA);
  await open(f,'card',browserB);
  const completing=(await attemptsFor(f.orgId)).sort((a,b)=>b.ordinal-a.ordinal)[0]!;
  await expect(completeAutopaySetup(f.partnerId,{checkoutSessionId:completing.checkoutSessionId!})).resolves.toMatchObject({outcome:'activated'});
  const consents=await withSystemDbAccessContext(()=>db.select().from(orgAutopayConsents).where(eq(orgAutopayConsents.orgId,f.orgId)));
  expect(consents).toHaveLength(1);
  expect(consents[0]).toMatchObject({ip:browserB.ip,userAgent:browserB.userAgent});
});

it('two browsers at once, the first session stored before the second starts: one open session',async()=>{
  const f=await fixture();
  let release!:()=>void;
  const firstStored=new Promise<void>(resolve=>{release=resolve;});
  const first=open(f,'card',browserA).finally(release);
  await firstStored;
  const second=await open(f,'card',browserB);
  await expect(first).resolves.toMatchObject({url:expect.any(String)});
  expect(openSessions().map(session=>session.url)).toEqual([second.url]);
  expect(await attemptsFor(f.orgId)).toHaveLength(2);
});

it('two browsers at once, the second starting before the first session is stored: one open session',async()=>{
  const f=await fixture();
  let unblock!:()=>void;
  const gate=new Promise<void>(resolve=>{unblock=resolve;});
  let entered!:()=>void;
  const firstCreating=new Promise<void>(resolve=>{entered=resolve;});
  provider.beforeCreate=async()=>{provider.beforeCreate=null;entered();await gate;};
  const first=open(f,'card',browserA);
  await firstCreating;
  const second=await open(f,'card',browserB);
  unblock();
  await expect(first).rejects.toMatchObject({status:409,details:{reason:'opened_elsewhere'}});
  expect(openSessions().map(session=>session.url)).toEqual([second.url]);
  expect(provider.sessions.size).toBe(2);
  expect(await attemptsFor(f.orgId)).toHaveLength(2);
});

it('a resumed attempt whose session a refusal expired gets a new session',async()=>{
  const f=await fixture();
  const setAutopay=(on:boolean)=>withSystemDbAccessContext(()=>db.update(partners).set({autopayEnabled:on}).where(eq(partners.id,f.partnerId)));
  // The partner switches automatic payments off while the first session is being made.
  provider.beforeCreate=async()=>{provider.beforeCreate=null;await setAutopay(false);};
  const refused=open(f,'card',browserA);
  await expect(refused).rejects.toThrow('Automatic payment setup was cancelled');
  // Not a race with another browser: the page keeps its permanent "can't be set up" answer.
  await expect(refused).rejects.toMatchObject({status:409,details:undefined});
  expect(provider.expired).toHaveLength(1);
  await setAutopay(true);
  const again=await open(f,'card',browserA);
  expect(openSessions().map(session=>session.url)).toEqual([again.url]);
  expect(await attemptsFor(f.orgId)).toHaveLength(2);
});

it('two calls from one browser at once both get the one session',async()=>{
  const f=await fixture();
  provider.createDelayMs=300;
  const results=await Promise.all([open(f,'card',browserA),open(f,'card',browserA)]);
  expect(results[1]!.url).toBe(results[0]!.url);
  expect(provider.sessions.size).toBe(1);
  expect(await attemptsFor(f.orgId)).toHaveLength(1);
});

it('two browsers at once, the second capturing between the first session being stored and its check: one open session',async()=>{
  const f=await fixture();
  let atCheck!:()=>void;
  const checking=new Promise<void>(resolve=>{atCheck=resolve;});
  let resume!:()=>void;
  const held=new Promise<void>(resolve=>{resume=resolve;});
  // Armed once the first call is creating its session: its next switch check is the one
  // after the session is stored, just before its check for another browser.
  provider.beforeCreate=async()=>{provider.beforeCreate=null;gateHook.next=async()=>{atCheck();await held;};};
  const first=open(f,'card',browserA);
  await checking;
  const [stored]=await attemptsFor(f.orgId);
  expect(stored!.checkoutSessionId).toBeTruthy();
  // The second browser's capture reads the first session and expires it.
  const second=await open(f,'card',browserB);
  expect(provider.expired).toContain(stored!.checkoutSessionId);
  resume();
  await expect(first).rejects.toMatchObject({status:409,details:{reason:'opened_elsewhere'}});
  expect(openSessions().map(session=>session.url)).toEqual([second.url]);
  expect(await attemptsFor(f.orgId)).toHaveLength(2);
});

describe('while the setup limiter cannot be read',()=>{
  const unchecked={setupLimiterUnavailable:true} as const;
  it('the same browser resumes its session and a fresh link opens its first one',async()=>{
    const f=await fixture();
    const first=await open(f,'card',browserA,unchecked);
    expect((await open(f,'card',browserA,unchecked)).url).toBe(first.url);
    expect(await attemptsFor(f.orgId)).toHaveLength(1);
    expect(openSessions().map(session=>session.url)).toEqual([first.url]);
  });
  it('a call that would open a second session beside the open one is refused for a retry, and the open session stays',async()=>{
    const f=await fixture();
    const first=await open(f,'card',browserA,unchecked);
    for(const [method,caller] of [['card',browserB],['us_bank_account',browserA]] as const){
      await expect(open(f,method,caller,unchecked)).rejects.toMatchObject({status:503,code:'CONCURRENT_MODIFICATION',
        details:{retryAfterSeconds:expect.any(Number)}});
    }
    expect(provider.expired).toEqual([]);
    expect(openSessions().map(session=>session.url)).toEqual([first.url]);
    expect(await attemptsFor(f.orgId)).toHaveLength(1);
    // Once the limiter answers again, the second browser opens its own session as before.
    const second=await open(f,'card',browserB);
    expect(openSessions().map(session=>session.url)).toEqual([second.url]);
  });
});
