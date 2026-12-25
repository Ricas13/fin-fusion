'use strict';

const { soft } = require('../platform/soft-failure');
const Stripe=require('stripe');
const {query,transaction}=require('../db');
const providerPricing=require('./provider-plan-pricing');
const accessVariants=require('./stream-variants');
const billingControl=require('./billing-control');
const providerSettings=require('./provider-settings');
const providerHttp=require('./provider-http');
const billingMode=require('./subscription-billing-mode');
const entitlement=require('../entitlements/subscription-state');
const planCapacity=require('../entitlements/plan-capacity');
const serviceScope=require('../entitlements/service-scope');
const providerOps=require('./provider-operations');
const notificationDispatch=require('../integrations/notification-dispatch');
const provisioning=require('../jellyfin/resilient-provisioning');
const provisioningHelpers=require('../jellyfin/provisioning-helpers');
const customerServerChoice=require('../jellyfin/customer-server-choice');
const reconciliationLock=require('../jellyfin/reconciliation-lock');

function planChangeRefusal(message){const error=new Error(message);error.planChangeRefusal=true;return error;}
function scheduleTargetPrice(schedule){let target=null;for(const phase of schedule?.phases||[])for(const item of phase?.items||[]){const price=typeof item?.price==='string'?item.price:item?.price?.id;if(price)target=price;}return target;}
async function stripeClient(){const cfg=await providerSettings.get('stripe');const key=cfg.restrictedKey||cfg.apiKey||'';if(!key)throw planChangeRefusal('Stripe is not configured.');return new Stripe(key,{apiVersion:'2026-06-24.dahlia',appInfo:{name:'CAPTAiNFiN',version:'1.4.0'},timeout:providerHttp.timeoutMs('stripe')});}
function monthlyValue(plan){const price=Number(plan?.price_minor_snapshot??plan?.price_minor??0),interval=String(plan?.billing_interval_snapshot||plan?.billing_interval||''),days=Math.max(1,Number(plan?.duration_days_snapshot??plan?.duration_days??30));if(interval==='month')return price;if(interval==='6_months')return price/6;if(interval==='year')return price/12;return price*30.4375/days;}
const STRIPE_CURRENCY_REAUTHORIZE='Stripe requires a new checkout to change billing currency. Stop automatic renewal first; your existing paid access stays available until its paid-through date. Then select your new currency and plan.';
function stripeChangeTiming(current,target,timing='auto'){
    const explicit=['immediate','period_end'].includes(timing)?timing:null,sameCurrency=billingMode.sameCurrency(current,target);
    if(explicit==='immediate'&&!sameCurrency)throw planChangeRefusal(STRIPE_CURRENCY_REAUTHORIZE);
    if(explicit)return explicit;
    if(!sameCurrency)return'period_end';
    return monthlyValue(target)>monthlyValue(current)?'immediate':'period_end';
}
function snapshotOf(row){const value=row?.commercial_snapshot;if(value&&typeof value==='object'&&!Array.isArray(value))return value;if(typeof value==='string'){try{const parsed=JSON.parse(value);return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{};}catch(_){return {};}}return {};}
function normalizedKind(target,mapping=null,requestedKind=null){const value=String(mapping?.variant_kind||mapping?.access_variant_kind||requestedKind||accessVariants.variantKind(target)||'');return['streams','households'].includes(value)?value:null;}
function mappingQuantity(target,mapping=null,requestedQuantity=null,requestedKind=null){const kind=normalizedKind(target,mapping,requestedKind),direct=Number(mapping?.access_quantity??mapping?.quantity??requestedQuantity);if(Number.isInteger(direct)&&direct>0)return direct;if(kind==='households'){const n=Number(mapping?.stremio_household_network_limit??target?.stremio_household_network_limit);return Number.isInteger(n)&&n>0?n:1;}const n=Number(mapping?.streams??target?.streams);return Number.isInteger(n)&&n>0?n:1;}
function subscriptionAccessQuantity(row,kind){const snapshot=snapshotOf(row),direct=Number(snapshot.accessQuantity);if(Number.isInteger(direct)&&direct>0)return direct;if(kind==='households'){const n=Number(snapshot.stremioHouseholdNetworkLimit??row?.stremio_household_network_limit_snapshot??row?.stremio_household_network_limit);return Number.isInteger(n)&&n>0?n:1;}const n=Number(snapshot.streams??row?.streams);return Number.isInteger(n)&&n>0?n:1;}
function mappingIdentity(mapping){return String(mapping?.provider_mapping_id||mapping?.access_variant_id||mapping?.external_id||mapping?.plan_price_id||'base');}
function selectedTarget(target,mapping,requestedKind=null,requestedQuantity=null){const kind=normalizedKind(target,mapping,requestedKind),quantity=mappingQuantity(target,mapping,requestedQuantity,requestedKind);return{...target,price_minor:Number(mapping.price_minor),currency:String(mapping.currency).toUpperCase(),plan_price_id:mapping.plan_price_id||target.plan_price_id||null,access_variant_id:mapping.access_variant_id||null,variant_kind:kind,access_quantity:quantity,streams:kind==='streams'?quantity:Number(mapping.streams||target.streams||1),stremio_household_network_limit:kind==='households'?quantity:Number(mapping.stremio_household_network_limit||target.stremio_household_network_limit||1)};}
function targetAccessLabel(target){const kind=normalizedKind(target,target,target.variant_kind),quantity=mappingQuantity(target,target,target.access_quantity,target.variant_kind);return kind==='households'?`${quantity} household${quantity===1?'':'s'}`:`${quantity} stream${quantity===1?'':'s'}`;}

async function outstandingExtensionCheckout(customerId,subscriptionId,{db=query}={}){
    if(!customerId||!subscriptionId)return null;
    const result=await db(`
        SELECT i.id,i.state,i.provider,i.provider_checkout_id
        FROM billing_checkout_intents i
        WHERE i.customer_id=$1
          AND COALESCE(i.commercial_snapshot->>'kind','')='subscription_extension'
          AND COALESCE(i.commercial_snapshot->>'extensionSubscriptionId','')=$2
          AND (
            (i.provider_checkout_id IS NOT NULL AND i.provider_terminal_at IS NULL AND COALESCE(i.capacity_hold_until,i.expires_at)>NOW())
            OR (i.state='open' AND i.provider_checkout_id IS NULL AND i.expires_at>NOW())
            OR (
              i.state='completed'
              AND NOT EXISTS(
                SELECT 1 FROM subscription_access_extensions extension_owner
                WHERE extension_owner.checkout_intent_id=i.id
              )
            )
          )
        ORDER BY i.created_at DESC
        LIMIT 1
    `,[customerId,String(subscriptionId)]);
    return result.rows[0]||null;
}
async function assertNoOutstandingExtensionCheckout(customerId,subscriptionId,{db=query}={}){
    const checkout=await outstandingExtensionCheckout(customerId,subscriptionId,{db});
    if(checkout)throw planChangeRefusal('A same-plan access extension checkout is still open or awaiting fulfillment. Complete or resolve it before changing plans.');
    return true;
}
async function reserveScheduledMediaPlacement(customerId,server,effectiveAt){
    if(!customerId||!server?.id||!effectiveAt)return null;
    const when=new Date(effectiveAt);
    if(!Number.isFinite(when.getTime()))throw new Error('Scheduled plan change has an invalid effective date.');
    // The short placement lease serializes the final-slot decision while the
    // durable customer_plan_changes row is created. Once that row exists it is
    // itself counted by user-capacity until applied/cancelled, so no long-lived
    // generic lease (and no orphaned ghost capacity) is required.
    return provisioningHelpers.reservePlacement(customerId,server);
}
async function releaseScheduledMediaPlacement(customerId,serverId){
    if(!customerId||!serverId)return;
    const lease=await query(`SELECT id FROM jellyfin_server_placement_leases
        WHERE customer_id=$1 AND server_id=$2
          AND (access_lane='primary' OR access_lane IS NULL)
        ORDER BY updated_at DESC LIMIT 1`,[customerId,serverId]);
    if(lease.rowCount)await provisioningHelpers.releaseDefinitivePlacementFailure(customerId,serverId,lease.rows[0].id);
}

async function currentRecurring(customerId,target=null){
    const [jellyfin,stremio,emby,addons]=await Promise.all([
        entitlement.effectiveSubscription(customerId,{includeBlocked:true}),
        entitlement.effectiveStremioSubscription(customerId,{includeBlocked:true}),
        entitlement.effectiveEmbySubscription(customerId,{includeBlocked:true}),
        entitlement.effectiveAddons(customerId,{includeBlocked:true})
    ]);
    const candidates=[jellyfin,stremio,emby,...(addons||[])].filter(row=>row&&entitlement.recurringProvider(row));
    if(!target)return candidates[0]||null;
    let matches;
    if(target.is_addon){matches=candidates.filter(row=>Boolean(row.is_addon)&&String(row.plan_id)===String(target.id));}
    else{matches=candidates.filter(row=>!Boolean(row.is_addon)&&!serviceScope.isFreeTier(row)&&serviceScope.overlaps(row,target));}
    const unique=[];const seen=new Set();for(const row of matches){const id=String(row.subscription_id||row.id);if(!seen.has(id)){seen.add(id);unique.push(row);}}
    if(unique.length>1)throw planChangeRefusal(`Multiple recurring ${serviceScope.label(target)} subscriptions overlap this plan. Resolve the duplicate billing state before changing plans.`);
    return unique[0]||null;
}

function contractSnapshot(target,mapping,provider='stripe',{mediaLocation=null,mediaServerId=null}={}){
    const kind=normalizedKind(target,mapping,target.variant_kind),quantity=mappingQuantity(target,mapping,target.access_quantity,target.variant_kind),streams=kind==='streams'?quantity:Number(mapping.streams||target.streams||1),households=kind==='households'?quantity:Number(mapping.stremio_household_network_limit||target.stremio_household_network_limit||1);
    return{kind:'direct_plan',provider,planId:target.id,planPriceId:mapping.plan_price_id||null,planCode:target.code,planName:target.name,accessVariantId:mapping.access_variant_id||null,accessVariantKind:kind,accessQuantity:quantity,priceMinor:Number(mapping.price_minor),discountedMinor:Number(mapping.price_minor),currency:String(mapping.currency).toUpperCase(),billingInterval:target.billing_interval,durationDays:Number(target.duration_days||30),streams,stremioHouseholdNetworkLimit:households,allowDownloads:Boolean(target.allow_downloads),allowVideoTranscoding:Boolean(target.allow_video_transcoding),allowAudioTranscoding:Boolean(target.allow_audio_transcoding),allowLiveTv:Boolean(target.allow_live_tv),allowLiveTvManagement:Boolean(target.allow_live_tv_management),serverClass:target.server_class,requestMovieQuotaLimit:target.request_movie_quota_limit==null?null:Number(target.request_movie_quota_limit),requestMovieQuotaDays:target.request_movie_quota_days==null?null:Number(target.request_movie_quota_days),requestTvQuotaLimit:target.request_tv_quota_limit==null?null:Number(target.request_tv_quota_limit),requestTvQuotaDays:target.request_tv_quota_days==null?null:Number(target.request_tv_quota_days),mediaLocation,mediaServerId,checkoutMode:'subscription',providerMappingId:mapping.external_id||null,providerMappingRecordId:mapping.provider_mapping_id||null};
}
async function applySnapshot(db,subscriptionId,target,mapping,{mediaLocation=null,mediaServerId=null}={}){const snapshot=contractSnapshot(target,mapping,'stripe',{mediaLocation,mediaServerId});await db.query(`UPDATE subscriptions SET plan_id=$2,provider_price_id_snapshot=$3,plan_name_snapshot=$4,plan_code_snapshot=$5,price_minor_snapshot=$6,currency_snapshot=$7,billing_interval_snapshot=$8,duration_days_snapshot=$9,commercial_snapshot=$10::jsonb,plan_price_id_snapshot=$11,provider_mapping_id_snapshot=$12,provider_mapping_external_id_snapshot=$3,service_type_snapshot=$15,media_location_preference=$13,media_server_id=$14,media_location_snapshot=$13,updated_at=NOW() WHERE id=$1`,[subscriptionId,target.id,mapping.external_id,target.name,target.code,Number(mapping.price_minor),String(mapping.currency).toUpperCase(),target.billing_interval,Number(target.duration_days||30),JSON.stringify(snapshot),mapping.plan_price_id||null,mapping.provider_mapping_id||null,mediaLocation,mediaServerId,target.service_type||'jellyfin']);}

async function uncheckedRecurringMapping(target,provider,currency,quantity){
    const shape=await providerPricing.planShape(target.code);if(!shape)return null;
    const requested=providerPricing.requestedQuantity(quantity,shape.kind)||shape.quantity;
    if(requested!==shape.quantity){const rows=await accessVariants.resolve(target.code,provider,currency,requested,'subscription');return rows[0]||null;}
    const result=await query(`SELECT p.*,pr.id plan_price_id,pr.price_minor,pr.currency,pr.is_default,NULL::uuid access_variant_id,pp.id provider_mapping_id,pp.external_id,pp.checkout_mode,pp.metadata AS provider_metadata FROM plans p JOIN plan_prices pr ON pr.plan_id=p.id AND pr.active=TRUE JOIN plan_provider_prices pp ON pp.plan_price_id=pr.id AND pp.plan_id=p.id WHERE p.id=$1 AND p.active=TRUE AND p.archived_at IS NULL AND p.audience IN ('direct','both') AND pp.provider=$2 AND pp.checkout_mode='subscription' AND pp.active=TRUE AND pr.currency=$3 ORDER BY pp.updated_at DESC LIMIT 1`,[target.id,provider,String(currency).toUpperCase()]);
    return result.rows[0]?{...result.rows[0],...accessVariants.accessFields(result.rows[0],{kind:shape.kind,quantity:shape.quantity,priceMinor:result.rows[0].price_minor,currency:result.rows[0].currency,paymentOptions:[]})}:null;
}
async function replacementMapping(current,target,provider,currency,quantity){
    const kind=accessVariants.variantKind(target),requested=providerPricing.requestedQuantity(quantity,kind)||accessVariants.baseQuantity(target),currentQuantity=subscriptionAccessQuantity(current,kind),samePlan=String(current.plan_id)===String(target.id);
    if(samePlan&&requested<=currentQuantity)return uncheckedRecurringMapping(target,provider,currency,requested);
    return providerPricing.getProviderPlan(target.code,provider,'subscription',currency,requested);
}

const PLAN_CHANGE_PROCESSING='A previous plan change is still being verified. Your existing access remains protected. Please check your account again shortly.';
async function assertNoUnresolvedPlanOperation(customerId,{db=query}={}){
    const outstanding=await db(`SELECT id FROM provider_operations WHERE scope='customer' AND owner_id=$1
      AND operation_type IN ('plan_change_immediate','plan_change_schedule')
      AND (state IN ('planned','provider_applied','local_applied')
           OR (state='failed' AND manual_review_required=TRUE))
      ORDER BY created_at DESC,id DESC LIMIT 1`,[customerId]);
    if(outstanding.rowCount)throw planChangeRefusal(PLAN_CHANGE_PROCESSING);
}
async function beginImmediatePlanOperation(customerId,subscriptionId,request){
    return transaction(async db=>{
        await db.query('SELECT id FROM customers WHERE id=$1 FOR UPDATE',[customerId]);
        const read=(sql,params)=>db.query(sql,params);
        await assertNoOutstandingExtensionCheckout(customerId,subscriptionId,{db:read});
        await assertNoUnresolvedPlanOperation(customerId,{db:read});
        const pending=await read("SELECT id FROM customer_plan_changes WHERE customer_id=$1 AND state IN ('pending','awaiting_checkout') LIMIT 1",[customerId]);
        if(pending.rowCount)throw planChangeRefusal('A plan change is already open. Cancel or complete it before requesting another one.');
        // A fresh deliberate commercial decision needs a fresh key. The
        // durable operation keeps that key for all retries and recovery.
        // Do not key forever on the target price: A->B->A->B is valid.
        return providerOps.begin({provider:'stripe',scope:'customer',ownerId:customerId,operationType:'plan_change_immediate',localReference:subscriptionId,request},{db:read});
    });
}
// ---- Immediate upgrades: collect the money BEFORE the upgraded access is granted ----------------------------------------
// proration_behavior=always_invoice bills the prorated difference at once (unused time on the old price is credited, the new
// price charged for the remainder, so remaining paid value is preserved). payment_behavior=error_if_incomplete makes Stripe
// refuse the whole update, leaving the subscription untouched, when that payment fails or needs customer authentication.
// The stable operation idempotency key makes a retry replay the same update instead of charging twice.
function immediateUpdateParams({item,priceId,remoteMetadata,customerId,targetPlanId,planPriceId,targetQuantity,proration}){
    return{
        items:[{id:item.id,price:priceId}],
        proration_behavior:proration?'always_invoice':'none',
        ...(proration?{payment_behavior:'error_if_incomplete'}:{}),
        expand:['latest_invoice'],
        metadata:{...(remoteMetadata||{}),internal_customer_id:customerId,internal_plan_id:targetPlanId,internal_plan_price_id:planPriceId||'',internal_access_quantity:String(targetQuantity)}
    };
}
function upgradeNotCollected(message){const error=new Error(message);error.code='UPGRADE_PAYMENT_NOT_COLLECTED';error.expose=true;return error;}
// Conclusive provider evidence that an immediate plan change both took effect and that any additional charge was collected.
function verifyImmediateUpgradeCollected(subscription,{targetPriceId,proration=true}={}){
    const item=subscription?.items?.data?.[0],price=typeof item?.price==='string'?item.price:item?.price?.id;
    if(!price||String(price)!==String(targetPriceId))throw upgradeNotCollected('Stripe has not applied the requested plan price.');
    if(!['active','trialing'].includes(String(subscription.status||'')))throw upgradeNotCollected(`Stripe subscription is ${subscription.status||'unknown'}, so the upgrade payment is not confirmed.`);
    if(!proration)return{collected:'not_required',amountPaid:0};
    const invoice=subscription.latest_invoice&&typeof subscription.latest_invoice==='object'?subscription.latest_invoice:null;
    // No update invoice at all means Stripe found nothing to charge (a zero-cost change).
    if(!invoice||invoice.billing_reason!=='subscription_update')return{collected:'nothing_due',amountPaid:0};
    const due=Number(invoice.amount_due||0);
    if(invoice.status==='paid')return{collected:due>0||Number(invoice.amount_paid||0)>0?'paid':'nothing_due',amountPaid:Number(invoice.amount_paid||0)};
    if(due<=0&&['void','draft'].includes(String(invoice.status||'')))return{collected:'nothing_due',amountPaid:0};
    throw upgradeNotCollected('The additional payment for this upgrade has not been collected, so the upgraded access was not granted.');
}
const PAYMENT_ERROR_CODES=/card_declined|insufficient_funds|expired_card|incorrect_cvc|incorrect_number|processing_error|generic_decline|do_not_honor|payment_intent_payment_attempt_failed|invoice_payment_intent_requires_action|subscription_payment_intent_requires_action|authentication_required|payment_intent_authentication_failure/i;
// Turns a Stripe payment/authentication failure into an accurate, customer-safe refusal. Existing access is untouched because Stripe
// rejects the update; this only explains it. Returns null for errors that are not payment related.
function paymentRefusalFromStripeError(error){
    if(!error||typeof error!=='object')return null;
    const code=String(error.code||error.raw?.code||''),decline=String(error.decline_code||error.raw?.decline_code||''),type=String(error.type||error.raw?.type||''),status=Number(error.statusCode||error.raw?.statusCode||0);
    const authentication=/authentication_required|payment_intent_authentication_failure|requires_action/i.test(`${code} ${decline}`)||/authentication|3d.?secure|requires action/i.test(String(error.message||''));
    if(!(type==='StripeCardError'||status===402||PAYMENT_ERROR_CODES.test(`${code} ${decline}`)||authentication))return null;
    const refusal=planChangeRefusal(authentication
        ?'Your bank needs to confirm this payment with extra authentication, so the upgrade was not applied. Your current plan and access are unchanged. Open the billing portal to re-authenticate or update your payment method, then try the upgrade again.'
        :'Your payment method could not be charged for this upgrade, so it was not applied. Your current plan and access are unchanged. Please update your payment method and try again.');
    refusal.expose=true;refusal.paymentRefusal=true;refusal.code=authentication?'PLAN_CHANGE_AUTHENTICATION_REQUIRED':'PLAN_CHANGE_PAYMENT_FAILED';refusal.cause=error;
    return refusal;
}

async function setStripePlan(current,target,{proration,currency,mapping=null,accessQuantity=null,mediaLocation=null,mediaServer=null}={}){
    mapping=mapping||await replacementMapping(current,target,'stripe',currency,accessQuantity);if(!mapping)throw new Error(`The target plan/access option is not configured for Stripe recurring billing in ${currency}.`);
    if(billingMode.currencyOf(current)&&!billingMode.sameCurrency(current,mapping))throw planChangeRefusal(STRIPE_CURRENCY_REAUTHORIZE);
    const subscriptionId=current.subscription_id||current.id,identity=mappingIdentity(mapping),targetKind=normalizedKind(target,mapping),targetQuantity=mappingQuantity(target,mapping,accessQuantity),currentQuantity=subscriptionAccessQuantity(current,targetKind),samePlan=String(current.plan_id)===String(target.id),reserveCapacity=!samePlan||(targetKind==='households'&&targetQuantity>currentQuantity);
    const op=await beginImmediatePlanOperation(current.customer_id,subscriptionId,{subscriptionId,targetPlanId:target.id,targetPlanPriceId:mapping.plan_price_id,targetAccessQuantity:targetQuantity,targetVariantKind:targetKind,targetPriceId:mapping.external_id,currency:mapping.currency,proration:Boolean(proration),targetMediaLocation:mediaLocation||null,targetMediaServerId:mediaServer?.id||null});
    let providerMutationAttempted=false,placementReservation=null;
    try{
        if(reserveCapacity){
            await transaction(async db=>{
                await planCapacity.lockAndAssert(db,target.id,target.name||'This plan',{
                    households:targetKind==='households'?targetQuantity:null,
                    excludeSubscriptionId:samePlan?subscriptionId:null
                });
                await db.query(`UPDATE provider_operations
                    SET provider_result=provider_result||'{"capacityReserved":true}'::jsonb,updated_at=NOW()
                    WHERE id=$1`,[op.id]);
            });
        }
        if(mediaServer)placementReservation=await provisioningHelpers.reservePlacement(current.customer_id,mediaServer);
        const client=await stripeClient(),remote=await client.subscriptions.retrieve(current.provider_subscription_id);if(remote.schedule)throw planChangeRefusal('This Stripe subscription already has a scheduled change. Cancel the pending change first.');const item=remote.items?.data?.[0];if(!item?.id)throw planChangeRefusal('Stripe subscription has no editable item.');
        providerMutationAttempted=true;
        const updated=await client.subscriptions.update(current.provider_subscription_id,immediateUpdateParams({item,priceId:mapping.external_id,remoteMetadata:remote.metadata,customerId:current.customer_id,targetPlanId:target.id,planPriceId:mapping.plan_price_id,targetQuantity,proration}),{idempotencyKey:op.idempotency_key});
        // Access is only upgraded locally once Stripe proves the price changed AND any additional charge was collected.
        const collection=verifyImmediateUpgradeCollected(updated,{targetPriceId:mapping.external_id,proration});
        await providerOps.providerApplied(op.id,{providerReference:updated.id,result:{priceId:mapping.external_id,status:updated.status||null,collection:collection.collected,amountPaidMinor:collection.amountPaid}});
        await transaction(async db=>{await applySnapshot(db,subscriptionId,target,mapping,{mediaLocation,mediaServerId:mediaServer?.id||null});await db.query(`UPDATE provider_operations SET state='local_applied',local_applied_at=COALESCE(local_applied_at,NOW()),last_error=NULL,updated_at=NOW() WHERE id=$1`,[op.id]);});
        const synced=await billingControl.syncSubscription(subscriptionId,{expectedProviderPriceId:mapping.external_id});if(!synced.ok)throw new Error(`Stripe accepted the plan change, but provider verification failed: ${synced.error}`);
        await providerOps.reconciled(op.id,{result:{subscriptionId,targetPlanId:target.id,targetPlanPriceId:mapping.plan_price_id,targetAccessQuantity:targetQuantity}});
        return{provider:'stripe',target,mapping,providerOperationId:op.id};
    }catch(error){
        // We know no provider call was attempted. Retire that unused decision
        // so recovery cannot charge later and the customer can retry normally.
        const recorded=await (providerMutationAttempted?providerOps.recordError(op.id,error):
            providerOps.markSuperseded(op.id,error,{result:{providerMutationAttempted:false}})).catch(soft('payments/customer-plan-change the provider call', ()=>null));
        const terminal=recorded?.state==='failed'&&['terminal','superseded'].includes(recorded?.failure_kind);
        if((!providerMutationAttempted||terminal)&&placementReservation?.placement_lease_id&&mediaServer?.id){
            await provisioningHelpers.releaseDefinitivePlacementFailure(current.customer_id,mediaServer.id,placementReservation.placement_lease_id).catch(soft('payments/customer-plan-change provisioningHelpers.releaseDefinitivePlacementFailure'));
        }
        const refusal=paymentRefusalFromStripeError(error);
        const surfaced=refusal||error;
        if(surfaced&&typeof surfaced==='object'){
            surfaced.providerOperationId=op.id;
            surfaced.providerOperationTerminal=terminal;
        }
        throw surfaced;
    }
}

async function createLocalChange(customerId,current,target,provider,actorUserId=null,{providerActionRequired=false,targetAccessQuantity=null,targetVariantKind=null,targetMediaLocation=null,targetMediaServerId=null,targetPriceId=null}={}){
    return transaction(async client=>{
        await client.query('SELECT id FROM customers WHERE id=$1 FOR UPDATE',[customerId]);
        await assertNoOutstandingExtensionCheckout(customerId,current.subscription_id||current.id,{db:(sql,params)=>client.query(sql,params)});
        await assertNoUnresolvedPlanOperation(customerId,{db:(sql,params)=>client.query(sql,params)});
        const samePlan=String(current.plan_id)===String(target.id);
        const currentQuantity=subscriptionAccessQuantity(current,targetVariantKind||accessVariants.variantKind(target));
        const householdIncrease=targetVariantKind==='households'&&Number(targetAccessQuantity||0)>currentQuantity;
        if(provider==='stripe'&&(!samePlan||householdIncrease)){
            await planCapacity.lockAndAssert(client,target.id,target.name||'This plan',{
                households:targetVariantKind==='households'?targetAccessQuantity:null,
                excludeSubscriptionId:samePlan?(current.subscription_id||current.id):null
            });
        }
        const prior=await client.query(`SELECT id FROM customer_plan_changes WHERE customer_id=$1 AND state IN ('pending','awaiting_checkout') LIMIT 1 FOR UPDATE`,[customerId]);if(prior.rowCount)throw new Error('A plan change is already open. Cancel or complete it before requesting another one.');
        const effective=new Date(current.current_period_end),created=await client.query(`INSERT INTO customer_plan_changes(customer_id,current_subscription_id,target_plan_id,provider,mode,state,effective_at,requested_by,provider_action_required,target_access_quantity,target_variant_kind,target_media_location,target_media_server_id,target_price_id) VALUES($1,$2,$3,$4,'period_end','pending',$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,[customerId,current.subscription_id||current.id,target.id,provider,effective,actorUserId,Boolean(providerActionRequired),targetAccessQuantity,targetVariantKind,targetMediaLocation,targetMediaServerId,targetPriceId]);
        await client.query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'customer.plan_change.schedule','customer',$2,$3::jsonb)`,[actorUserId,customerId,JSON.stringify({changeId:created.rows[0].id,fromPlanId:current.plan_id,toPlanId:target.id,targetAccessQuantity,targetVariantKind,targetMediaLocation,targetMediaServerId,provider,effectiveAt:effective.toISOString(),providerActionRequired:Boolean(providerActionRequired)})]);
        return created.rows[0];
    });
}

// Stripe cannot schedule two different currencies on one Customer. A fresh
// customer-authorized checkout after the existing paid term is the safe path.
async function recordStripeCurrencyChange(customerId,current,target,mapping,actorUserId=null,options={}){
    if(billingMode.sameCurrency(current,target)||!current.cancel_at_period_end||!mapping?.external_id||!billingMode.sameCurrency(target,mapping)||current.source!=='stripe'||!billingMode.validRecurringProviderReference(current))throw planChangeRefusal(STRIPE_CURRENCY_REAUTHORIZE);
    const client=await stripeClient(),remote=await client.subscriptions.retrieve(current.provider_subscription_id);
    const item=remote.items?.data?.[0],end=Number(item?.current_period_end)*1000;
    if(remote.id!==current.provider_subscription_id||remote.status!=='active'||remote.cancel_at_period_end!==true||remote.schedule||remote.items?.data?.length!==1||!Number.isFinite(end)||end!==+new Date(current.current_period_end))throw planChangeRefusal('Stripe has not confirmed the end of your current paid period. Synchronise billing before switching currency.');
    return createLocalChange(customerId,current,target,'stripe',actorUserId,{...options,providerActionRequired:true,targetPriceId:mapping.external_id});
}

async function scheduleStripeProvider(current,target,change,{currency,mapping=null,accessQuantity=null}={}){
    const requested=accessQuantity||change.target_access_quantity||null;mapping=mapping||await replacementMapping(current,target,'stripe',currency,requested);if(!mapping)throw new Error(`The target plan/access option is not configured for Stripe recurring billing in ${currency}.`);
    if(billingMode.currencyOf(current)&&!billingMode.sameCurrency(current,mapping))throw planChangeRefusal(STRIPE_CURRENCY_REAUTHORIZE);
    const identity=mappingIdentity(mapping),op=await providerOps.begin({provider:'stripe',scope:'customer',ownerId:current.customer_id,operationType:'plan_change_schedule',localReference:change.id,idempotencyKey:`customer-plan-schedule:${change.id}:${identity}`,request:{changeId:change.id,subscriptionId:current.provider_subscription_id,targetPlanId:target.id,targetPlanPriceId:mapping.plan_price_id,targetAccessQuantity:mappingQuantity(target,mapping,requested),targetVariantKind:normalizedKind(target,mapping),targetPriceId:mapping.external_id,currency:mapping.currency,targetMediaLocation:change.target_media_location||null,targetMediaServerId:change.target_media_server_id||null}});
    let providerMutationAttempted=false;
    try{
        const client=await stripeClient(),remote=await client.subscriptions.retrieve(current.provider_subscription_id,{expand:['items.data.price','schedule']}),item=remote.items?.data?.[0],sourcePrice=typeof item?.price==='string'?item.price:item?.price?.id;if(!item?.id||!sourcePrice)throw planChangeRefusal('Stripe subscription has no editable item.');
        const start=Number(item.current_period_start),end=Number(item.current_period_end);if(!Number.isFinite(start)||!Number.isFinite(end)||end<=Math.floor(Date.now()/1000))throw planChangeRefusal('Stripe did not return a future billing boundary for this subscription.');
        let schedule=remote.schedule;if(typeof schedule==='string')schedule=await client.subscriptionSchedules.retrieve(schedule);
        if(schedule){const owner=String(schedule.metadata?.internal_customer_id||''),scheduleChangeId=String(schedule.metadata?.captainfin_plan_change_id||'');if(owner&&owner!==String(current.customer_id))throw planChangeRefusal('Stripe subscription is controlled by another schedule. Review it in Stripe before changing the plan.');if(!scheduleChangeId)throw planChangeRefusal('Stripe subscription already has an external schedule. Review it in Stripe before changing the plan.');if(scheduleChangeId!==String(change.id))throw planChangeRefusal('Stripe subscription is already controlled by another CAPTAiNFiN plan change. Cancel or reconcile it before changing the plan.');}
        else{providerMutationAttempted=true;schedule=await client.subscriptionSchedules.create({from_subscription:current.provider_subscription_id},{idempotencyKey:`${op.idempotency_key}:create`});}
        const phaseStart=Number(schedule.current_phase?.start_date||start),quantity=Math.max(1,Number(item.quantity||1)),targetQuantity=mappingQuantity(target,mapping,requested),targetKind=normalizedKind(target,mapping);
        await providerOps.observed(op.id,{result:{preparedScheduleId:schedule.id,sourcePrice}});providerMutationAttempted=true;
        const updated=await client.subscriptionSchedules.update(schedule.id,{end_behavior:'release',proration_behavior:'none',metadata:{...(schedule.metadata||{}),internal_customer_id:String(current.customer_id),captainfin_plan_change_id:String(change.id),target_plan_id:String(target.id),target_plan_price_id:String(mapping.plan_price_id||''),target_access_quantity:String(targetQuantity),target_variant_kind:String(targetKind||'')},phases:[{start_date:phaseStart,end_date:end,items:[{price:sourcePrice,quantity}],proration_behavior:'none'},{start_date:end,iterations:1,items:[{price:mapping.external_id,quantity}],proration_behavior:'none',metadata:{internal_customer_id:String(current.customer_id),internal_plan_id:String(target.id),internal_plan_price_id:String(mapping.plan_price_id||''),internal_access_quantity:String(targetQuantity)}}]},{idempotencyKey:`${op.idempotency_key}:phases`});
        await providerOps.providerApplied(op.id,{providerReference:updated.id,result:{scheduleStatus:updated.status||'active',sourcePrice,targetPrice:mapping.external_id,targetAccessQuantity:targetQuantity,effectiveAt:new Date(end*1000).toISOString()}});
        await transaction(async db=>{await db.query(`UPDATE customer_plan_changes SET provider_schedule_id=$2,provider_schedule_state=$3,source_price_id=$4,target_price_id=$5,target_access_quantity=$6,target_variant_kind=$7,error=NULL,updated_at=NOW() WHERE id=$1`,[change.id,updated.id,updated.status||'active',sourcePrice,mapping.external_id,targetQuantity,targetKind]);await db.query(`UPDATE provider_operations SET state='local_applied',local_applied_at=COALESCE(local_applied_at,NOW()),last_error=NULL,updated_at=NOW() WHERE id=$1`,[op.id]);});
        await providerOps.reconciled(op.id,{result:{changeId:change.id,targetPlanPriceId:mapping.plan_price_id,targetAccessQuantity:targetQuantity}});
        return{...change,provider_schedule_id:updated.id,provider_schedule_state:updated.status,source_price_id:sourcePrice,target_price_id:mapping.external_id,target_access_quantity:targetQuantity,target_variant_kind:targetKind,provider_operation_id:op.id,mapping};
    }catch(error){
        if(error&&typeof error==='object')error.planChangeMutationAttempted=providerMutationAttempted;
        const recorded=await providerOps.recordError(op.id,error,error.planChangeRefusal&&!providerMutationAttempted?{terminal:true}:{}).catch(soft('payments/customer-plan-change providerOps.recordError', ()=>null));
        if(error&&typeof error==='object'){
            error.providerOperationId=op.id;
            error.providerOperationTerminal=recorded?.state==='failed'&&recorded?.failure_kind==='terminal';
        }
        throw error;
    }
}

async function assertNoAmbiguousLegacyMediaAssignment(customerId,current,target){
    if(current?.media_server_id||!customerServerChoice.mediaServerType(target))return;
    const provider=customerServerChoice.mediaServerType(target);
    const existing=await query(`
        SELECT COUNT(*)::int AS count
        FROM jellyfin_accounts ja
        JOIN jellyfin_servers js ON js.id=ja.server_id
        WHERE ja.customer_id=$1
          AND ja.account_purpose='jellyfin'
          AND COALESCE(js.media_server_type,'jellyfin')=$2
    `,[customerId,provider]);
    if(Number(existing.rows[0]?.count||0)>0){
        throw planChangeRefusal('Your current media server assignment needs administrator repair before this paid plan change can be made safely.');
    }
}

async function requestChangeUnlocked({customerId,targetPlanCode,targetCurrency='GBP',targetAccessQuantity=null,targetVariantKind=null,mediaLocation=null,timing='auto',actorUserId=null}){
    const targetResult=await query(`SELECT * FROM plans WHERE code=$1 AND active=TRUE AND visible=TRUE AND archived_at IS NULL AND (effective_from IS NULL OR effective_from<=NOW()) AND (effective_until IS NULL OR effective_until>NOW()) AND audience IN ('direct','both') LIMIT 1`,[String(targetPlanCode||'').trim()]);if(!targetResult.rowCount)throw new Error('Target plan is not available.');
    const baseTarget=targetResult.rows[0],price=await query(`SELECT * FROM plan_prices WHERE plan_id=$1 AND currency=$2 AND active=TRUE LIMIT 1`,[baseTarget.id,String(targetCurrency||'').toUpperCase()]);if(!price.rowCount)throw new Error(`Target plan is not available in ${targetCurrency}.`);
    let target={...baseTarget,price_minor:Number(price.rows[0].price_minor),currency:price.rows[0].currency,plan_price_id:price.rows[0].id},current=await currentRecurring(customerId,target);if(!current)return{handled:false};
    await assertNoOutstandingExtensionCheckout(customerId,current.subscription_id||current.id);
    await assertNoUnresolvedPlanOperation(customerId);
    if(Number(current.service_extension_days||0)>0)throw planChangeRefusal('This subscription has prepaid extension time remaining. Use that paid time before changing plan, currency or access allowance.');
    const provider=current.source;if(!['stripe','paypal'].includes(provider))return{handled:false};
    const mapping=await replacementMapping(current,target,provider,target.currency,targetAccessQuantity);if(!mapping)throw new Error(`The selected access option is not configured for ${provider==='stripe'?'Stripe':'PayPal'} recurring billing in ${target.currency}.`);
    target=selectedTarget(target,mapping,targetVariantKind,targetAccessQuantity);
    await assertNoAmbiguousLegacyMediaAssignment(customerId,current,target);
    let targetMediaLocation=null,targetMediaServer=null;
    if(customerServerChoice.mediaServerType(target)){
        targetMediaServer=await customerServerChoice.reusableAssignedServerForPlan(current,target,mediaLocation||null);
        if(targetMediaServer){
            targetMediaLocation=targetMediaServer.selected_location||customerServerChoice.locationLabel(targetMediaServer.location);
        }else{
            targetMediaLocation=await customerServerChoice.resolveAcquisitionLocation(target,mediaLocation,{requireSelection:true});
            targetMediaServer=await customerServerChoice.selectServerForLocation(target,targetMediaLocation,{requireSelection:true});
            targetMediaLocation=targetMediaServer?.selected_location||targetMediaLocation;
        }
    }
    const kind=normalizedKind(target,mapping,targetVariantKind),quantity=mappingQuantity(target,mapping,targetAccessQuantity,targetVariantKind),currentQuantity=subscriptionAccessQuantity(current,kind),samePlanCurrency=String(current.plan_id)===String(target.id)&&String(current.currency_snapshot||current.currency||'').toUpperCase()===String(target.currency).toUpperCase(),sameProviderPrice=!current.provider_price_id_snapshot||String(current.provider_price_id_snapshot)===String(mapping.external_id);
    if(samePlanCurrency&&currentQuantity===quantity&&sameProviderPrice)throw new Error('That is already your current plan, currency and access allowance.');
    const existing=await pendingForCustomer(customerId);if(existing)throw new Error('A plan change is already open. Cancel or complete it before requesting another one.');
    if(provider==='stripe'){
        if(!billingMode.sameCurrency(current,target)){
            const local=await recordStripeCurrencyChange(customerId,current,target,mapping,actorUserId,{targetAccessQuantity:quantity,targetVariantKind:kind,targetMediaLocation,targetMediaServerId:targetMediaServer?.id||null});
            return{handled:true,mode:'period_end_manual_authorization',message:`Your current paid access remains until ${new Date(local.effective_at).toLocaleDateString('en-GB')}. A fresh Stripe checkout for ${target.name} · ${targetAccessLabel(target)} (${target.currency}) will be available after that date. No new payment has been taken.`};
        }
        const requested=stripeChangeTiming(current,target,timing);
        if(requested==='immediate'){
            const changed=await setStripePlan(current,target,{proration:true,currency:target.currency,mapping,accessQuantity:quantity,mediaLocation:targetMediaLocation,mediaServer:targetMediaServer});
            await query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'customer.plan_change.immediate','customer',$2,$3::jsonb)`,[actorUserId,customerId,JSON.stringify({provider:'stripe',fromPlanId:current.plan_id,toPlanId:target.id,targetPlanPriceId:target.plan_price_id,targetAccessQuantity:quantity,targetVariantKind:kind,currency:target.currency,fromCurrency:billingMode.currencyOf(current),toCurrency:billingMode.currencyOf(target),fromMonthlyValue:monthlyValue(current),toMonthlyValue:monthlyValue(target),providerOperationId:changed.providerOperationId})]);
            return{handled:true,mode:'immediate',message:`Plan changed to ${target.name} · ${targetAccessLabel(target)} (${target.currency}). Any prorated difference has been charged to your payment method.`};
        }
        let scheduledPlacement=null,local=null;
        try{
            if(targetMediaServer&&String(targetMediaServer.id)!==String(current.media_server_id||''))scheduledPlacement=await reserveScheduledMediaPlacement(customerId,targetMediaServer,current.current_period_end);
            local=await createLocalChange(customerId,current,target,'stripe',actorUserId,{targetAccessQuantity:quantity,targetVariantKind:kind,targetMediaLocation,targetMediaServerId:targetMediaServer?.id||null});
            // Keep the ordinary short placement lease until its normal expiry.
            // New code deduplicates it with the durable plan-change reservation;
            // an N-1 web process can still see the lease during rolling cutover.
            const scheduled=await scheduleStripeProvider(current,target,local,{currency:target.currency,mapping,accessQuantity:quantity});
            return{handled:true,mode:'period_end',message:`Plan change to ${target.name} · ${targetAccessLabel(target)} (${target.currency}) is scheduled in Stripe for your next renewal (${new Date(scheduled.effective_at).toLocaleDateString('en-GB')}).`};
        }catch(error){
            if(!local){if(scheduledPlacement?.placement_lease_id)await releaseScheduledMediaPlacement(customerId,targetMediaServer?.id).catch(soft('payments/customer-plan-change releaseScheduledMediaPlacement'));throw error;}
            const terminal=Boolean((error.planChangeRefusal&&!error.planChangeMutationAttempted)||error.providerOperationTerminal);
            if(terminal&&targetMediaServer?.id)await releaseScheduledMediaPlacement(customerId,targetMediaServer.id).catch(soft('payments/customer-plan-change releaseScheduledMediaPlacement'));
            await query(`UPDATE customer_plan_changes SET state=CASE WHEN $3::boolean THEN 'failed' ELSE state END,error=$2,updated_at=NOW() WHERE id=$1`,[local.id,String(error.message).slice(0,1000),terminal]);
            throw error;
        }
    }
    if(provider==='paypal'){
        if(!current.cancel_at_period_end)throw new Error('PayPal cannot replace an active billing agreement in place. Stop renewal first; your current paid access will remain until its paid-through date. You can then select the new plan for a fresh PayPal authorization.');
        await createLocalChange(customerId,current,target,'paypal',actorUserId,{providerActionRequired:true,targetAccessQuantity:quantity,targetVariantKind:kind,targetMediaLocation,targetMediaServerId:targetMediaServer?.id||null});
        return{handled:true,mode:'period_end_manual_authorization',message:`Your target is recorded as ${target.name} · ${targetAccessLabel(target)}. Current PayPal access remains until ${new Date(current.current_period_end).toLocaleDateString('en-GB')}; a new PayPal authorization in your selected currency will be required after that date.`};
    }
    return{handled:false};
}

async function scheduledStripeSubscription(change){const result=await query(`SELECT s.*,s.id AS subscription_id,COALESCE(s.price_minor_snapshot,p.price_minor) price_minor,COALESCE(s.currency_snapshot,p.currency) currency,COALESCE(s.billing_interval_snapshot,p.billing_interval) billing_interval,COALESCE(s.duration_days_snapshot,p.duration_days) duration_days,p.code,p.name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.id=$1 AND s.customer_id=$2 AND s.superseded_by IS NULL AND s.source='stripe' AND s.status IN ('active','trialing','past_due','paused') LIMIT 1`,[change.current_subscription_id,change.customer_id]);const current=result.rows[0]||null;if(!current||!entitlement.recurringProvider(current))throw planChangeRefusal('Current subscription changed before scheduled plan change.');return current;}

function planChangeLockKey(customerId){return `captainfin:plan-change:${String(customerId||'').trim()}`;}
async function withPlanChangeLock(customerId,fn){
    if(!customerId)throw new Error('Customer is required for plan-change locking.');
    return reconciliationLock.withDatabaseLock(planChangeLockKey(customerId),fn,{timeoutMs:30000});
}
async function requestChange(input){
    return withPlanChangeLock(input?.customerId,()=>requestChangeUnlocked(input));
}

async function applyDueStripe(){
    const due=await query(`SELECT pc.*,p.code target_code,p.name target_name,s.customer_id FROM customer_plan_changes pc JOIN plans p ON p.id=pc.target_plan_id JOIN subscriptions s ON s.id=pc.current_subscription_id WHERE pc.state='pending' AND pc.provider='stripe' AND NOT pc.provider_action_required AND pc.effective_at<=NOW() ORDER BY pc.effective_at LIMIT 50`),summary={total:due.rowCount,succeeded:0,failed:0,pending:0},failures=[];
    for(const change of due.rows){
        await withPlanChangeLock(change.customer_id,async()=>{
        try{
            const current=await scheduledStripeSubscription(change),target=(await query('SELECT * FROM plans WHERE id=$1',[change.target_plan_id])).rows[0];if(!target)throw planChangeRefusal('Target plan no longer exists.');
            const targetPrice=String(change.target_price_id||'');if(!targetPrice)throw planChangeRefusal('Scheduled Stripe target price is missing. Review the pending provider schedule.');
            const mapping=await providerPricing.getProviderPlanByExternalId('stripe',targetPrice);if(!mapping||String(mapping.id)!==String(target.id)||mapping.checkout_mode!=='subscription')throw planChangeRefusal('Scheduled Stripe target mapping no longer matches the target plan/access option.');
            if(change.target_access_quantity&&mappingQuantity(target,mapping)!==Number(change.target_access_quantity))throw planChangeRefusal('Scheduled Stripe target mapping no longer matches the selected access allowance.');
            const client=await stripeClient(),remote=await client.subscriptions.retrieve(current.provider_subscription_id,{expand:['items.data.price','schedule']}),remotePrice=typeof remote.items?.data?.[0]?.price==='string'?remote.items.data[0].price:remote.items?.data?.[0]?.price?.id;
            if(remotePrice===targetPrice){
                const synced=await billingControl.syncSubscription(current.subscription_id,{expectedProviderPriceId:targetPrice});if(!synced.ok)throw new Error(`Target price observed, but canonical provider verification failed: ${synced.error}`);
                await transaction(async db=>{
                    let dueMediaLocation=null,dueMediaServer=null;
                    const dbQuery=(sql,params)=>db.query(sql,params);
                    if(customerServerChoice.mediaServerType(target)){
                        const requestedLocation=change.target_media_location||current.media_location_preference||null;
                        if(change.target_media_server_id){
                            // Stripe has already switched to the scheduled price.
                            // The commercial state must now converge locally even
                            // if the committed server is temporarily offline or
                            // drained; provisioning is retried separately. Keeping
                            // the old plan here could let a cheaper downgrade retain
                            // richer access or leave an upgrade billed but absent.
                            dueMediaServer=(await db.query(`
                                SELECT id,location,media_server_type
                                FROM jellyfin_servers
                                WHERE id=$1
                                LIMIT 1
                            `,[change.target_media_server_id])).rows[0]||null;
                            if(!dueMediaServer)throw planChangeRefusal('The media server committed to this scheduled Stripe change no longer exists. Manual review is required.');
                            if(customerServerChoice.mediaServerType(target)!==String(dueMediaServer.media_server_type||'jellyfin')){
                                throw planChangeRefusal('The media server committed to this scheduled Stripe change no longer matches the target service provider. Manual review is required.');
                            }
                            dueMediaLocation=requestedLocation||customerServerChoice.locationLabel(dueMediaServer.location);
                        }else{
                            // Legacy/N-1 scheduled changes did not persist a
                            // concrete media server. Preserve their old behavior
                            // and resolve the best currently valid placement.
                            dueMediaServer=await customerServerChoice.reservedServerIfEligible(target,current.media_server_id,requestedLocation,{db:dbQuery});
                            if(dueMediaServer){
                                dueMediaLocation=dueMediaServer.selected_location||customerServerChoice.locationLabel(dueMediaServer.location);
                            }else{
                                dueMediaLocation=await customerServerChoice.resolveAcquisitionLocation(target,requestedLocation,{db:dbQuery,requireSelection:true});
                                dueMediaServer=await customerServerChoice.selectServerForLocationLocked(target,dueMediaLocation,{db:dbQuery,requireSelection:true});
                                dueMediaLocation=dueMediaServer?.selected_location||dueMediaLocation;
                            }
                        }
                    }
                    await applySnapshot(db,current.subscription_id,target,mapping,{mediaLocation:dueMediaLocation,mediaServerId:dueMediaServer?.id||null});
                });
                await releaseScheduledMediaPlacement(change.customer_id,change.target_media_server_id).catch(soft('payments/customer-plan-change releaseScheduledMediaPlacement'));
                await provisioning.reconcileCustomer(change.customer_id);
                await query(`UPDATE customer_plan_changes SET state='applied',provider_schedule_state='applied',error=NULL,updated_at=NOW() WHERE id=$1 AND state='pending'`,[change.id]);
                summary.succeeded++;return;
            }
            let schedule=remote.schedule||null;if(typeof schedule==='string'){try{schedule=await client.subscriptionSchedules.retrieve(schedule);}catch(error){if(billingControl.providerMissing(error))throw planChangeRefusal('Stripe schedule no longer exists and the target price was not applied. Manual review is required.');throw error;}}
            if(change.provider_schedule_id){if(schedule?.id&&String(schedule.id)!==String(change.provider_schedule_id))throw planChangeRefusal('Stripe subscription is attached to a different schedule than the local plan change. Manual review is required.');if(!schedule){try{schedule=await client.subscriptionSchedules.retrieve(change.provider_schedule_id);}catch(error){if(billingControl.providerMissing(error))throw planChangeRefusal('Recorded Stripe schedule no longer exists and the target price was not applied. Manual review is required.');throw error;}}}
            if(!schedule){await query(`UPDATE customer_plan_changes SET provider_schedule_state='waiting_provider',error=NULL,updated_at=NOW() WHERE id=$1`,[change.id]);summary.pending++;return;}
            const owner=String(schedule.metadata?.internal_customer_id||''),scheduleChangeId=String(schedule.metadata?.captainfin_plan_change_id||'');if(owner&&owner!==String(change.customer_id))throw planChangeRefusal('Stripe schedule is owned by another customer. Manual review is required.');if(!scheduleChangeId)throw planChangeRefusal('Stripe schedule is not owned by a CAPTAiNFiN plan change. Manual review is required.');if(scheduleChangeId!==String(change.id))throw planChangeRefusal('Stripe schedule belongs to a different CAPTAiNFiN plan change. Manual review is required.');
            const scheduledTarget=scheduleTargetPrice(schedule);if(scheduledTarget&&scheduledTarget!==targetPrice)throw planChangeRefusal('Stripe schedule target no longer matches the intended plan price. Manual review is required.');if(['released','completed','canceled'].includes(String(schedule.status)))throw planChangeRefusal(`Stripe schedule ${schedule.status} without applying the target price.`);
            await query(`UPDATE customer_plan_changes SET provider_schedule_id=COALESCE(provider_schedule_id,$2),provider_schedule_state=$3,error=NULL,updated_at=NOW() WHERE id=$1`,[change.id,schedule.id,schedule.status||'waiting_provider']);summary.pending++;
        }catch(error){if(error.planChangeRefusal)await query(`UPDATE customer_plan_changes SET state='failed',error=$2,updated_at=NOW() WHERE id=$1`,[change.id,String(error.message).slice(0,1000)]);else await query(`UPDATE customer_plan_changes SET error=$2,updated_at=NOW() WHERE id=$1 AND state='pending'`,[change.id,String(error.message).slice(0,1000)]);summary.failed++;failures.push(String(error.message||error).replace(/[\r\n\t]+/g,' ').slice(0,300));}
        });
    }
    if(failures.length)summary.warning=`${summary.failed} Stripe plan change${summary.failed===1?'':'s'} failed: ${[...new Set(failures)].slice(0,2).join('; ')}`.slice(0,1000);
    return summary;
}

async function advanceManualChange(change){
    // Never tell a Stripe customer to buy again before the prior agreement is
    // terminal at Stripe AND its recorded paid period has actually elapsed.
    if(change.provider==='stripe'){
        const current=(await query('SELECT * FROM subscriptions WHERE id=$1 AND customer_id=$2',[change.current_subscription_id,change.customer_id])).rows[0];
        if(!current||current.source!=='stripe'||(!current.cancel_at_period_end&&!['cancelled','expired'].includes(current.status))||current.superseded_by||!billingMode.validRecurringProviderReference(current)||+new Date(current.current_period_end)>Date.now())return false;
        const client=await stripeClient();
        let remote;
        try{remote=await client.subscriptions.retrieve(current.provider_subscription_id);}
        catch(error){if(!billingControl.providerMissing(error))throw error;}
        if(remote&&(remote.id!==current.provider_subscription_id||!['canceled','incomplete_expired'].includes(remote.status)))return false;
    }
    return transaction(async client=>{
        await client.query('SELECT id FROM customers WHERE id=$1 FOR UPDATE',[change.customer_id]);
        const updated=await client.query(`UPDATE customer_plan_changes pc SET state='awaiting_checkout',updated_at=NOW()
            WHERE pc.id=$1 AND pc.state='pending' AND pc.effective_at<=NOW()
            AND (pc.provider='paypal' OR (pc.provider='stripe' AND pc.provider_action_required
              AND EXISTS(SELECT 1 FROM subscriptions s WHERE s.id=pc.current_subscription_id AND s.customer_id=pc.customer_id AND (s.cancel_at_period_end OR s.status IN ('cancelled','expired')) AND s.current_period_end<=NOW() AND s.superseded_by IS NULL))) RETURNING id`,[change.id]);
        if(!updated.rowCount)return false;
        await client.query(`INSERT INTO audit_log(action,entity_type,entity_id,metadata) VALUES('customer.plan_change.awaiting_checkout','customer',$1,$2::jsonb)`,[change.customer_id,JSON.stringify({changeId:change.id,targetPlanId:change.target_plan_id,targetPlanCode:change.target_code,targetAccessQuantity:change.target_access_quantity,targetVariantKind:change.target_variant_kind,effectiveAt:change.effective_at,provider:change.provider})]);
        return true;
    });
}
async function expireDuePaypal(){
    // Historical function name retained for the automation worker. Both
    // providers now support a renewal-boundary fresh-authorization decision.
    const due=await query(`SELECT pc.*,p.code target_code,p.name target_name,s.customer_id FROM customer_plan_changes pc JOIN plans p ON p.id=pc.target_plan_id JOIN subscriptions s ON s.id=pc.current_subscription_id WHERE pc.state='pending' AND (pc.provider='paypal' OR (pc.provider='stripe' AND pc.provider_action_required)) AND pc.effective_at<=NOW() ORDER BY pc.effective_at LIMIT 50`),summary={total:due.rowCount,notified:0,failed:0};
    for(const change of due.rows){
        await withPlanChangeLock(change.customer_id,async()=>{
            try{
                if(!await advanceManualChange(change))return;
                const provider=change.provider==='stripe'?'Stripe':'PayPal';
                const effectiveDate=new Date(change.effective_at).toLocaleDateString('en-GB'),access=change.target_access_quantity?` (${change.target_access_quantity} ${change.target_variant_kind==='households'?'household':'stream'}${Number(change.target_access_quantity)===1?'':'s'})`:'';
                await notificationDispatch.dispatch({eventType:'subscription.plan_change.requires_checkout',customerId:change.customer_id,subject:`Start checkout to switch to ${change.target_name}`,text:`Your previous ${provider} renewal ended on ${effectiveDate}. To continue with ${change.target_name}${access}, start a new ${provider} checkout for that plan from your account.`,adminText:`A customer's ${provider} plan change to ${change.target_name}${access} is awaiting a fresh checkout (previous renewal ended ${effectiveDate}).`,dedupeKey:`plan-change-awaiting-checkout:${change.id}`}).catch(error=>console.warn('Plan-change checkout reminder failed:',error.message));summary.notified++;
            }catch(error){summary.failed++;console.warn('Plan-change expiry failed:',{changeId:change.id,error:error.message});}
        });
    }
    return summary;
}
async function cancelPendingChangeUnlocked(customerId,actorUserId=null){const pending=await pendingForCustomer(customerId);if(!pending)throw new Error('There is no open plan change to cancel.');let warning='';if(pending.provider==='stripe'&&pending.provider_schedule_id){const client=await stripeClient();try{const schedule=await client.subscriptionSchedules.retrieve(pending.provider_schedule_id);if(['active','not_started'].includes(String(schedule.status)))await client.subscriptionSchedules.release(schedule.id);}catch(error){throw new Error(`Stripe schedule could not be released safely: ${error.message}`);}}if(pending.provider==='paypal'&&pending.provider_action_required)warning=' Your existing PayPal renewal state is unchanged; cancelling this target does not create or restore a PayPal agreement.';await transaction(async client=>{await client.query(`UPDATE customer_plan_changes SET state='cancelled',provider_schedule_state=CASE WHEN provider='stripe' THEN 'released' ELSE provider_schedule_state END,updated_at=NOW() WHERE id=$1`,[pending.id]);await client.query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'customer.plan_change.cancel','customer',$2,$3::jsonb)`,[actorUserId,customerId,JSON.stringify({changeId:pending.id,targetPlanId:pending.target_plan_id,targetAccessQuantity:pending.target_access_quantity,targetVariantKind:pending.target_variant_kind,targetMediaServerId:pending.target_media_server_id||null,effectiveAt:pending.effective_at,provider:pending.provider,providerScheduleId:pending.provider_schedule_id,previousState:pending.state})]);});await releaseScheduledMediaPlacement(customerId,pending.target_media_server_id).catch(soft('payments/customer-plan-change releaseScheduledMediaPlacement'));return{...pending,warning};}
async function cancelPendingChange(customerId,actorUserId=null){return withPlanChangeLock(customerId,()=>cancelPendingChangeUnlocked(customerId,actorUserId));}

async function pendingForCustomer(customerId){const result=await query(`SELECT pc.*,p.name target_plan_name,p.code target_plan_code FROM customer_plan_changes pc JOIN plans p ON p.id=pc.target_plan_id WHERE pc.customer_id=$1 AND pc.state IN ('pending','awaiting_checkout') ORDER BY pc.created_at DESC LIMIT 1`,[customerId]);return result.rows[0]||null;}

module.exports={immediateUpdateParams,verifyImmediateUpgradeCollected,paymentRefusalFromStripeError,STRIPE_CURRENCY_REAUTHORIZE,recordStripeCurrencyChange,advanceManualChange,PLAN_CHANGE_PROCESSING,assertNoUnresolvedPlanOperation,beginImmediatePlanOperation,requestChange,requestChangeUnlocked,withPlanChangeLock,planChangeLockKey,applyDueStripe,expireDuePaypal,pendingForCustomer,currentRecurring,setStripePlan,scheduledStripeSubscription,scheduleStripeProvider,cancelPendingChange,monthlyValue,stripeChangeTiming,contractSnapshot,applySnapshot,planChangeRefusal,scheduleTargetPrice,subscriptionAccessQuantity,mappingQuantity,normalizedKind,replacementMapping,selectedTarget,reserveScheduledMediaPlacement,releaseScheduledMediaPlacement,assertNoAmbiguousLegacyMediaAssignment,cancelPendingChangeUnlocked,outstandingExtensionCheckout,assertNoOutstandingExtensionCheckout};