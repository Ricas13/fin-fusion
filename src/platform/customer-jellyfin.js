'use strict';

const { soft } = require('./soft-failure');
const express=require('express');
const {rateLimit}=require('express-rate-limit');
const customers=require('../customers');
const provisioning=require('../jellyfin/resilient-provisioning');
const customerMediaAccess=require('../access/customer-media-access');
const cleanupReturn=require('../entitlements/jellyfin-cleanup-return');
const inactivityStatus=require('../automation/customer-inactivity-status');
const runtimeSettings=require('./runtime-settings');
const customerNav=require('./customer-nav-html');
const requestUsers=require('../integrations/request-user-sync');
const routeRateLimit=require('../security/route-rate-limit');
const csrf=require('../auth/csrf');
const {query}=require('../db');

const accessSurfaceLimit=rateLimit({windowMs:60000,limit:120,standardHeaders:'draft-8',legacyHeaders:false,message:'Too many access requests. Try again shortly.'});
const mediaMutationLimit=routeRateLimit.middleware({scope:'customer-access-media-credentials',max:10,windowSeconds:900});
const requestPasswordLimit=routeRateLimit.middleware({scope:'customer-access-request-password',max:10,windowSeconds:900});

function requireCustomer(req,res,next){
  if(req.session?.customerId&&req.session?.customerUserId)return next();
  return res.redirect('/account/login?next='+encodeURIComponent(req.originalUrl||'/account/access'));
}
function entitlementName(entitlement){return entitlement?.contract_plan_name||entitlement?.plan_name||entitlement?.name||entitlement?.contract_plan_code||entitlement?.code||'Streaming access';}
function entitlementStreams(entitlement){const value=Number(entitlement?.streams||0);return Number.isFinite(value)&&value>0?Math.max(1,Math.floor(value)):null;}
function mediaType(account){return String(account?.media_server_type||'jellyfin').toLowerCase()==='emby'?'emby':'jellyfin';}
function mediaLabel(account){return mediaType(account)==='emby'?'Emby':'Jellyfin';}
function accessLabel(account){if(mediaType(account)==='emby')return'Emby Share';return String(account?.access_lane||'primary')==='free'?'Free Server':'Premium Jellyfin';}
function serviceType(subscription){const type=String(subscription?.service_type_snapshot||subscription?.service_type||'jellyfin').toLowerCase();return ['jellyfin','emby','stremio','bundle'].includes(type)?type:'jellyfin';}
function subscriptionKind(subscription){if(subscription?.is_free_tier)return'Free Server';const type=serviceType(subscription);if(type==='emby')return'Emby Share';if(type==='stremio')return'Stremio';if(type==='bundle')return'Jellyfin + Stremio';return String(subscription?.billing_interval_snapshot||subscription?.billing_interval)==='trial'?'Jellyfin trial':'Premium Jellyfin';}
function subscriptionName(subscription){return subscription?.plan_name||subscription?.contract_plan_name||subscription?.name||subscription?.plan_code||subscription?.code||'Streaming access';}
function planPriceMinor(subscription){const value=subscription?.price_minor_snapshot??subscription?.price_minor??0;return Number.isFinite(Number(value))?Number(value):0;}
function asDate(value){if(!value)return null;const date=new Date(value);return Number.isNaN(date.getTime())?null:date;}
function redirectAccess(res,key,message,hash=''){
  const params=new URLSearchParams();
  params.set(key,String(message||''));
  return res.redirect('/account/access?'+params.toString()+(hash?'#'+encodeURIComponent(hash):''));
}
function legacyAccessRedirect(req,res){
  const params=new URLSearchParams();
  for(const [key,value] of Object.entries(req.query||{})){
    if(Array.isArray(value))value.forEach(item=>params.append(key,String(item)));
    else if(value!==undefined&&value!==null)params.set(key,String(value));
  }
  const queryString=params.toString();
  return res.redirect(302,'/account/access'+(queryString?'?'+queryString:''));
}
function inactiveReason(subscription,holdType=null,{removedForInactivity=false}={}){
  if(removedForInactivity||holdType==='inactivity_policy'||holdType==='jellyfin_cleanup')return'Free Server access was removed because the activity requirements were not met.';
  if(holdType==='payment_delinquency')return'Access ended because payment could not be collected.';
  if(holdType==='admin_hold'||holdType==='admin_disabled')return'Access was removed by an administrator.';
  const status=String(subscription?.status||'').toLowerCase();
  const interval=String(subscription?.billing_interval_snapshot||subscription?.billing_interval||'').toLowerCase();
  if(status==='refunded'||status==='refund')return'Access ended because the payment was refunded.';
  if(status==='canceled'||status==='cancelled')return'Your subscription was cancelled and this access is no longer active.';
  if(status==='expired'&&interval==='trial')return'Your trial ended.';
  if(status==='expired')return'This plan reached the end of its access period.';
  const end=asDate(subscription?.current_period_end);
  if(end&&end.getTime()<=Date.now())return interval==='trial'?'Your trial ended.':'This plan reached the end of its access period.';
  return'This plan is no longer active.';
}
function inactiveEndAt(subscription){return subscription?.current_period_end||subscription?.canceled_at||subscription?.cancelled_at||subscription?.updated_at||null;}
function hoursUntil(date,now=Date.now()){const parsed=asDate(date);return parsed?(parsed.getTime()-now)/3600000:null;}
function addHours(date,hours){const parsed=asDate(date);return parsed&&Number.isFinite(hours)?new Date(parsed.getTime()+hours*3600000):null;}
function freeAccessHealth(status,{now=Date.now()}={}){
  if(!status?.applies)return null;
  const policy=status.policy||{};
  const firstPlaybackGraceDays=Number(policy.firstPlaybackGraceDays);
  const playbackWindowDays=Number(policy.playbackWindowDays);
  const minimumPlaybackMinutes=Number(policy.minimumPlaybackMinutes);
  const allocationStart=asDate(status.allocationStartAt);
  const firstPlayback=asDate(status.firstPlaybackAt);
  const activated=Boolean(firstPlayback||status.hasPlayback||status.currentlyPlaying);
  const playbackMinutes=Math.max(0,Number(status.playbackMinutes)||0);
  const rulesText=`Free Server rules: play your first stream within ${firstPlaybackGraceDays} day${firstPlaybackGraceDays===1?'':'s'} of receiving a place, then watch at least ${minimumPlaybackMinutes} minutes in every ${playbackWindowDays}-day period. Periods are fixed, counted from the day you received your place, and only checked when one ends. Extra minutes do not carry over to later periods. Only playback through your Free Server access counts; playback through paid/Premium access does not count toward this requirement.`;
  const enforcementNote=status.automationProtected
    ?'Automatic inactivity removal is disabled for this protected account.'
    :status.globalEnforcementEnabled===false
      ?'Automatic inactivity removal is paused by the administrator.'
      :status.enforcementReady
        ?null
        :'Automatic removal is temporarily paused while playback telemetry is unavailable.';

  if(!activated){
    const removalAt=Number.isFinite(firstPlaybackGraceDays)&&firstPlaybackGraceDays>0
      ?addHours(allocationStart,firstPlaybackGraceDays*24)
      :null;
    const remainingHours=removalAt?hoursUntil(removalAt,now):null;
    let detail=remainingHours==null
        ?'Play something on the Free Server to activate this place.'
        :remainingHours<=0
          ?'The first-play deadline has been reached.'
          :`Play something within about ${Math.max(1,Math.ceil(remainingHours))} hours to activate this place.`;
    if(enforcementNote)detail+=` ${enforcementNote}`;
    return{
      tone:'bad',
      label:'Play something to activate',
      detail,
      rulesText,
      removalAt,
      remainingHours,
      activated:false,
      firstPlaybackMet:false,
      activityMet:false,
      minimumMet:false,
      playbackMinutes,
      firstPlaybackGraceDays,
      minimumPlaybackMinutes,
      playbackWindowDays,
      enforcementNote
    };
  }

  const minimumMet=playbackMinutes>=minimumPlaybackMinutes;
  const deadline=asDate(status.usageDeadlineAt);
  const deadlineHours=deadline?hoursUntil(deadline,now):null;
  const removalAt=deadlineHours!=null&&deadlineHours>0?deadline:null;
  const remainingHours=removalAt?deadlineHours:null;
  const urgent=Boolean(status.eligible||remainingHours==null||remainingHours<=48);
  const tone=minimumMet?'good':urgent?'bad':'warn';
  const label=minimumMet?"You're good":'Needs playback';
  const left=remainingHours==null?'':remainingHours>=48?`${Math.floor(remainingHours/24)} days`:`about ${Math.max(1,Math.ceil(remainingHours))} hour${Math.ceil(remainingHours)<=1?'':'s'}`;
  let detail=minimumMet
    ?`You have ${playbackMinutes} minutes in this ${playbackWindowDays}-day period, so you've met it.${left?` A new period starts in ${left} and you'll have the whole ${playbackWindowDays} days to watch again.`:''}`
    :`You have ${playbackMinutes} of the required ${minimumPlaybackMinutes} minutes.${left?` You have ${left} left to watch the rest.`:''}`;
  if(status.currentlyPlaying&&!minimumMet)detail+=' Your current stream is still being counted.';
  if(status.eligible)detail+=' Access can be removed on the next eligible automation run.';
  if(enforcementNote)detail+=` ${enforcementNote}`;
  return{
    tone,
    label,
    detail,
    rulesText,
    removalAt,
    remainingHours,
    activated:true,
    firstPlaybackMet:true,
    activityMet:true,
    minimumMet,
    playbackMinutes,
    firstPlaybackGraceDays,
    minimumPlaybackMinutes,
    playbackWindowDays,
    enforcementNote
  };
}
async function inactiveAccessHistory(customerId,portal,returnStatus){
  const holdResult=await query(`SELECT hold_type,source_key,reason,created_at FROM customer_access_holds WHERE customer_id=$1 AND released_at IS NULL ORDER BY created_at DESC`,[customerId]).catch(soft('platform/customer-jellyfin customer_access_holds', ()=>({rows:[]})));
  const holdByPlan=new Map();
  for(const hold of holdResult.rows||[]){const match=String(hold.source_key||'').match(/^plan:(.+)$/);if(match&&!holdByPlan.has(match[1]))holdByPlan.set(match[1],hold);}
  // Inactivity removal ends the Free subscription, so only the audit trail says why it ended.
  const removalResult=await query(`SELECT metadata->>'subscriptionId' subscription_id FROM audit_log WHERE entity_type='customer' AND entity_id=$1::text AND action IN ('customer.inactivity.remove_jellyfin','customer.inactivity.finalize_free_plan')`,[customerId]).catch(soft('platform/customer-jellyfin audit_log', ()=>({rows:[]})));
  const inactivitySubscriptions=new Set((removalResult.rows||[]).map(row=>String(row.subscription_id||'')).filter(Boolean));
  const freePlanId=String(returnStatus?.freePlanId||'');
  const rows=(Array.isArray(portal?.subscriptions)?portal.subscriptions:[]).filter(subscription=>!subscription?.is_addon&&['jellyfin','emby','stremio','bundle'].includes(serviceType(subscription)));
  const items=[];
  for(const subscription of rows){
    const planId=String(subscription.plan_id||''),hold=holdByPlan.get(planId)||null,endedForInactivity=inactivitySubscriptions.has(String(subscription.id||subscription.subscription_id||''))&&!customerNav.liveServiceSubscription(subscription),removedForInactivity=endedForInactivity||Boolean(returnStatus?.canRestoreDeletedFree&&subscription.is_free_tier&&(!freePlanId||planId===freePlanId));
    if(customerNav.liveServiceSubscription(subscription)&&!hold&&!removedForInactivity)continue;
    items.push({
      id:String(subscription.id||subscription.subscription_id||`${planId}:${subscription.created_at||''}`),
      planId:planId||null,
      planCode:subscription.plan_code||subscription.contract_plan_code||subscription.code||null,
      planName:subscriptionName(subscription),
      kind:subscriptionKind(subscription),
      reason:inactiveReason(subscription,hold?.hold_type,{removedForInactivity}),
      endedAt:inactiveEndAt(subscription),
      paid:planPriceMinor(subscription)>0&&String(subscription.billing_interval_snapshot||subscription.billing_interval||'')!=='trial',
      status:String(subscription.status||'inactive')
    });
  }
  const deduped=new Map();
  for(const item of items.sort((a,b)=>new Date(b.endedAt||0)-new Date(a.endedAt||0))){const key=item.planId||item.planCode||item.id;if(!deduped.has(key))deduped.set(key,item);}
  return[...deduped.values()].slice(0,8);
}

async function mediaRows(customerId){
  return customerMediaAccess.mediaRows(customerId);
}

async function entitlementForAccount(customerId,account,accessSnapshot=null){
  return customerMediaAccess.entitlementForAccount(customerId,account,{accessSnapshot});
}

function mergeAccount(account,portalAccount,profile,entitlement,error=null){
  const effective=profile?.effective||null;
  const available=effective?effective.entitlementRows.filter(row=>row.effective).map(row=>row.name):[];
  const selected=effective?effective.visibleNames:[];
  const type=mediaType(account);
  return{
    id:account.id,
    serviceType:type,
    serviceLabel:mediaLabel(account),
    accessLabel:accessLabel(account),
    serverName:account.server_name||`${mediaLabel(account)} server`,
    serverLocation:account.server_location||entitlement?.media_location_snapshot||entitlement?.media_location_preference||'',
    publicUrl:account.public_url||'',
    username:account.jellyfin_username||'',
    accessLane:account.access_lane||'primary',
    disabled:Boolean(!entitlement||account.disabled||!account.server_enabled||entitlement?.blocked),
    passwordSetupRequired:Boolean(account.password_setup_required),
    canRename:Boolean(portalAccount?.can_rename_jellyfin_username),
    planName:entitlementName(entitlement),
    streams:entitlementStreams(entitlement),
    subscriptionId:entitlement?.subscription_id||null,
    availableLibraries:available,
    selectedLibraries:selected,
    librarySelectionSaved:Boolean(effective?.selection),
    librarySelectable:type==='jellyfin'&&Boolean(entitlement),
    libraryError:error?String(error.message||error):null
  };
}

async function accessAccountsForCustomer(customerId,portal){
  const portalAccounts=new Map((Array.isArray(portal?.accounts)?portal.accounts:[]).map(account=>[String(account.id),account]));
  const context=await customerMediaAccess.accessContext(customerId,{accounts:portal?.accounts,accessSnapshot:portal?.accessSnapshot});
  const rows=context.accounts;
  const result=[];
  for(const account of rows){
    const entitlement=customerMediaAccess.entitlementForAccountFromContext(account,context);
    if(!entitlement)continue;
    if(mediaType(account)!=='jellyfin'){
      result.push(mergeAccount(account,portalAccounts.get(String(account.id)),null,entitlement));
      continue;
    }
    try{
      const profile=entitlement?await provisioning.libraryPolicyForAccount(customerId,account,entitlement):null;
      result.push(mergeAccount(account,portalAccounts.get(String(account.id)),profile,entitlement));
    }catch(error){
      console.warn('Customer My Access library profile unavailable:',{customerId,accountId:account.id,error:error.message});
      result.push(mergeAccount(account,portalAccounts.get(String(account.id)),null,entitlement,error));
    }
  }
  return result;
}

async function requestStateForCustomer(customerId){
  const [access,configuration]=await Promise.all([
    requestUsers.requestAccessForCustomer(customerId).catch(soft('platform/customer-jellyfin requestUsers.requestAccessForCustomer', ()=>null)),
    requestUsers.configuration().catch(soft('platform/customer-jellyfin requestUsers.configuration', ()=>({configured:false})))
  ]);
  return{
    access,
    configuration,
    eligible:Boolean(configuration?.configured&&access?.entitlement_active)
  };
}

async function assertMediaAccess(customerId,accountId){
  const decision=await customerMediaAccess.credentialAccess(customerId,accountId);
  if(decision.ok)return{account:decision.account,entitlement:decision.entitlement};
  if(decision.reason==='not_found')throw new Error('Streaming account not found.');
  const label=mediaLabel(decision.account);
  if(decision.reason==='account_unavailable')throw new Error(`${label} access is currently unavailable.`);
  throw new Error(`${label} credential management requires current ${label} access.`);
}

function createCustomerJellyfinRouter(){
  const router=express.Router();
  router.use('/account/access',accessSurfaceLimit);

  router.get('/account/jellyfin',requireCustomer,legacyAccessRedirect);
  router.get('/account/access-history.json',requireCustomer,async(req,res)=>{
    try{
      const customerId=req.session.customerId,portal=await customers.getCustomerPortal(customerId),returnStatus=await cleanupReturn.returningCustomerStatus(customerId).catch(soft('platform/customer-jellyfin cleanupReturn.returningCustomerStatus', ()=>({eligible:false,canRestoreDeletedFree:false,freePlanId:null})));
      res.setHeader('Cache-Control','no-store, private, max-age=0');
      return res.json({items:await inactiveAccessHistory(customerId,portal,returnStatus)});
    }catch(error){console.warn('Customer inactive access history unavailable:',{customerId:req.session.customerId,error:error.message});return res.status(503).json({items:[]});}
  });
  router.get('/account/access',requireCustomer,async(req,res,next)=>{
    try{
      await runtimeSettings.ensureLoaded();
      const customerId=req.session.customerId;
      const portal=await customers.getCurrentCustomerPortal(customerId);
      if(!portal)throw new Error('Customer portal state is unavailable.');
      const incompleteFreeSubscriptionId=customerMediaAccess.incompleteFreeSubscriptionIdFromState(portal.accessSnapshot?.free);
      const rawSubscriptions=(Array.isArray(portal.subscriptions)?portal.subscriptions:[])
        .filter(subscription=>!incompleteFreeSubscriptionId||String(subscription.subscription_id||subscription.id||'')!==incompleteFreeSubscriptionId)
        .sort((a,b)=>new Date(a.subscription_created_at||a.created_at||0)-new Date(b.subscription_created_at||b.created_at||0));
      const [accounts,requestState,returnStatus,rawFreeUsage]=await Promise.all([
        accessAccountsForCustomer(customerId,portal),
        requestStateForCustomer(customerId),
        cleanupReturn.returningCustomerStatus(customerId).catch(error=>({eligible:false,canRestoreDeletedFree:false,freePlanId:null,error:error.message})),
        inactivityStatus.customerStatus(customerId).catch(error=>({applies:false,error:error.message,telemetry:{ready:false}}))
      ]);
      const subscriptions=rawSubscriptions,freeUsage=freeAccessHealth(rawFreeUsage);
      if(!subscriptions.length&&!requestState.eligible){
        if(incompleteFreeSubscriptionId){
          const message='You do not currently have a Free Server plan. Choose an available plan from the plans page if you want access again.';
          return res.redirect('/account?message='+encodeURIComponent(message)+'#plans');
        }
        const removed=await query(`
          SELECT 1
          FROM audit_log a
          WHERE a.entity_type='customer'
            AND a.entity_id=$1::text
            AND a.action IN ('customer.inactivity.remove_jellyfin','customer.inactivity.finalize_free_plan')
            AND NOT EXISTS (
              SELECT 1 FROM subscriptions s
              WHERE s.customer_id=$1::uuid
                AND s.created_at>a.created_at
            )
          ORDER BY a.created_at DESC
          LIMIT 1
        `,[customerId]).catch(soft('platform/customer-jellyfin audit_log', ()=>({rowCount:0})));
        if(removed.rowCount){
          const message='Your Free Server access was removed because of inactivity. You now have no active Free Server plan. There is nothing reserved to restore; choose an available plan from the plans page if you want access again.';
          return res.redirect('/account?message='+encodeURIComponent(message)+'#plans');
        }
        return res.redirect('/account?error='+encodeURIComponent('You do not currently have active streaming access.'));
      }
      res.setHeader('Cache-Control','no-store, private, max-age=0');
      res.setHeader('Pragma','no-cache');
      return res.render('customer/jellyfin',{
        siteName:runtimeSettings.siteName(),portal,accounts,subscriptions,requestState,returnStatus,freeUsage,
        navOptions:customerNav.optionsFromPortal(portal),csrfToken:csrf.token(req),
        message:req.query.message||null,error:req.query.error||returnStatus.error||rawFreeUsage.error||null
      });
    }catch(error){return next(error);}
  });

  router.post('/account/access/media/:accountId/password',requireCustomer,mediaMutationLimit,async(req,res)=>{
    if(!csrf.verify(req))return redirectAccess(res,'error','Invalid or expired security token',`account-${req.params.accountId}`);
    const password=String(req.body.password||''),confirm=String(req.body.confirmPassword||'');
    if(password.length<8||password.length>200)return redirectAccess(res,'error','Streaming-service passwords must be between 8 and 200 characters.',`account-${req.params.accountId}`);
    if(password!==confirm)return redirectAccess(res,'error','Passwords do not match.',`account-${req.params.accountId}`);
    try{
      const {account}=await assertMediaAccess(req.session.customerId,req.params.accountId);
      await provisioning.setJellyfinPassword(req.session.customerId,req.params.accountId,password,{clearSetupRequired:true,clearResetRequired:true});
      await query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'customer.media_password.change','customer',$2,$3::jsonb)`,[
        req.session.customerUserId,req.session.customerId,JSON.stringify({accountId:req.params.accountId,serviceType:mediaType(account),source:'my_access',secretStored:false})
      ]).catch(soft('platform/customer-jellyfin audit_log'));
      return redirectAccess(res,'message',`${mediaLabel(account)} password updated.`,`account-${req.params.accountId}`);
    }catch(error){return redirectAccess(res,'error',error.message||'Streaming-service password could not be updated.',`account-${req.params.accountId}`);}
  });

  router.post('/account/access/media/:accountId/username',requireCustomer,mediaMutationLimit,async(req,res)=>{
    if(!csrf.verify(req))return redirectAccess(res,'error','Invalid or expired security token',`account-${req.params.accountId}`);
    try{
      const {account}=await assertMediaAccess(req.session.customerId,req.params.accountId);
      await provisioning.renameJellyfinAccount(req.session.customerId,req.params.accountId,req.body.username,{actorUserId:req.session.customerUserId});
      return redirectAccess(res,'message',`${mediaLabel(account)} username updated. Your watched history and profile stay with the same account.`,`account-${req.params.accountId}`);
    }catch(error){return redirectAccess(res,'error',error.message||'Streaming username could not be updated.',`account-${req.params.accountId}`);}
  });

  router.post('/account/access/requests/password',requireCustomer,requestPasswordLimit,async(req,res)=>{
    if(!csrf.verify(req))return redirectAccess(res,'error','Invalid or expired security token','overseerr');
    const password=String(req.body.password||''),confirm=String(req.body.confirmPassword||'');
    if(password.length<8||password.length>200)return redirectAccess(res,'error','Overseerr password must be between 8 and 200 characters.','overseerr');
    if(password!==confirm)return redirectAccess(res,'error','Overseerr passwords do not match.','overseerr');
    try{
      const state=await requestStateForCustomer(req.session.customerId);
      if(!state.eligible)throw new Error('Overseerr password management requires an active plan or trial.');
      await requestUsers.setCustomerPassword(req.session.customerId,password);
      await query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'customer.request_password.change','customer',$2,$3::jsonb)`,[
        req.session.customerUserId,req.session.customerId,JSON.stringify({source:'my_access',secretStored:false})
      ]).catch(soft('platform/customer-jellyfin audit_log'));
      return redirectAccess(res,'message','Overseerr password updated.','overseerr');
    }catch(error){return redirectAccess(res,'error',error.message||'Overseerr password could not be updated.','overseerr');}
  });

  return router;
}

module.exports={createCustomerJellyfinRouter,accessAccountsForCustomer,mediaRows,mergeAccount,entitlementForAccount,requestStateForCustomer,assertMediaAccess,freeAccessHealth,inactiveAccessHistory};