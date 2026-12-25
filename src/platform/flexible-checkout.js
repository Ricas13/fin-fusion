'use strict';

const { soft } = require('./soft-failure');
const moneyFormat=require('./money-format');
const express=require('express');
const customers=require('../customers');
const stripe=require('../payments/stripe');
const paypal=require('../payments/paypal');
const providerPricing=require('../payments/provider-plan-pricing');
const planPricing=require('../payments/plan-pricing');
const providerSettings=require('../payments/provider-settings');
const intents=require('../payments/checkout-intents');
const discounts=require('../payments/discounts');
const zeroValueCheckout=require('../payments/zero-value-checkout');
const planChange=require('../payments/customer-plan-change');
const samePlanRepurchase=require('../payments/same-plan-repurchase');
const carriedTime=require('../payments/carried-time');
const paidValueTransfer=require('../payments/paid-value-transfer');
const serviceScope=require('../entitlements/service-scope');
const commerce=require('../payments/commerce-control');
const serviceCreditReservations=require('../payments/service-credit-reservations');
const {query}=require('../db');
const csrf=require('../auth/csrf');
const runtimeSettings=require('./runtime-settings');
const operations=require('./operations-settings');
const routeRateLimit=require('../security/route-rate-limit');
const {rateLimit,ipKeyGenerator}=require('express-rate-limit');
const publicError=require('./public-error');
const customerServerChoice=require('../jellyfin/customer-server-choice');
// Per-address burst limiter (express-rate-limit) in front of the persistent per-customer limiters below.
// It bounds unauthenticated and authenticated request floods before any session, database or provider work.
const checkoutBurstLimit=rateLimit({windowMs:60*1000,limit:120,standardHeaders:'draft-7',legacyHeaders:false,keyGenerator:req=>ipKeyGenerator(req.ip||req.socket?.remoteAddress||'unknown'),message:'Too many checkout requests. Please try again shortly.'});
// Existing recurring customers change plan through the provider's proration workflow, which cannot take a reserved promo code.
// A submitted code is therefore refused up front instead of being silently ignored.
const CHECKOUT_UNCONFIRMED_MESSAGE='We could not confirm your checkout with the payment provider. Nothing has been charged. Please try again in a moment.';
const PROMO_NOT_APPLICABLE_TO_PLAN_CHANGE='Promo codes cannot be applied when changing an existing recurring plan. Remove the promo code and try again, or use the code when starting a new plan. Nothing was changed or charged.';
const checkoutStartLimit=routeRateLimit.middleware({scope:'customer-checkout-start',max:20,windowSeconds:3600});
const checkoutReadLimit=routeRateLimit.middleware({scope:'customer-checkout-read',max:240,windowSeconds:3600});
const checkoutActionLimit=routeRateLimit.middleware({scope:'customer-checkout-action',max:60,windowSeconds:3600});
const CHECKOUT_SAFE=[
 'Choose a server location before continuing.',
 'That server location is no longer available. Choose another location.',
 'Another media account placement is still being completed on this server. Try this checkout again shortly.',
 'Invalid or expired security token','Plan is required',
 /^This plan is not configured for .+ in .+$/,/^That payment type is not available for this plan in .+$/,
 /^(Stripe|PayPal) checkout is temporarily unavailable until its payment callback is configured\.$/,
 'PayPal discount codes currently apply only to one-time payments',
 'Service credit cannot be combined with a recurring PayPal subscription. Use Stripe, a one-time PayPal option, or full service credit.',
 'Service credit cannot be used for a same-plan access extension.',
 PROMO_NOT_APPLICABLE_TO_PLAN_CHANGE,
 CHECKOUT_UNCONFIRMED_MESSAGE,
 paidValueTransfer.CHARGE_UNSUPPORTED,
 'This win-back code is only available for a new subscription.',
 'Only your current paid plan can be extended. Refresh the page and try again.',
 'The selected extension no longer matches your current plan.',
 'The selected access allowance no longer matches your current plan.',
 /^Mixed service-credit checkout is for activating a new .+ service\. End the current overlapping service before applying credit to a new provider checkout\.$/,
 /^You already have recurring .+ access\. Manage or cancel that service before starting another recurring subscription\.$/,
 'That is already your current plan, currency and access allowance.',
 /^The selected access option is not configured for (Stripe|PayPal) recurring billing in .+\.$/,
 'That discount code is not valid or has expired','That discount code does not apply to this plan','That discount code has reached its redemption limit',
 "That discount code's currency does not match this plan",
 'You have already used that discount code','You have already used or reserved that discount code',
 'Checkout intent was not found for this discount reservation','Discount reservation customer does not match the checkout intent',
 'Discounts can only be reserved for an open checkout intent','Checkout intent has already expired',
 'Checkout intent is not available for service credit.',
 'Checkout intent not found.','Checkout intent has expired or was already used.','Checkout state verification failed.',
 'Provider checkout does not match the local checkout intent.','Checkout intent belongs to a different billing scope.',
 'Checkout intent belongs to a different provider.','Checkout intent belongs to a different account.','Invalid checkout completion state.',
 /^A checkout is already in progress\./,
 /^An existing (Stripe|PayPal) checkout is still awaiting completion\./,
 /^An existing (Stripe|PayPal) checkout has already been created with the payment provider\./,
 'A plan change is already open for this subscription. Complete or resolve it before buying extra time.',
 planChange.PLAN_CHANGE_PROCESSING,
 planChange.STRIPE_CURRENCY_REAUTHORIZE,
 'Stripe has not confirmed the end of your current paid period. Synchronise billing before switching currency.',
 'A same-plan access extension checkout is still open or awaiting fulfillment. Complete or resolve it before changing plans.',
 ...Object.values(samePlanRepurchase.MESSAGES),
 ...Object.values(carriedTime.MESSAGES)
];
function checkoutErrorRedirect(res,error,context,fallback){const{message}=publicError.present(error,{context,fallback,safe:CHECKOUT_SAFE});return res.redirect('/account?error='+encodeURIComponent(message));}
function requireCustomer(req,res,next){return req.session?.customerId&&req.session?.customerUserId?next():res.redirect('/account/login?next='+encodeURIComponent(req.originalUrl||'/account'));}
// A provider create call can fail ambiguously (timeout, dropped connection, 5xx, an in-flight duplicate): the checkout may or may
// not exist at the provider. Both providers replay an identical request that carries the same idempotency key, and begin() always
// keys the call by the local intent id, so retrying the identical call is safe and cannot create a second checkout or charge.
function ambiguousProviderOutcome(provider,error){
 if(!error||typeof error!=='object'||error.planChangeRefusal)return false;
 if(error.retryable===true)return true;
 const status=Number(error.statusCode||error.status||error.raw?.statusCode||0);
 if(status===409)return true;
 // Provider adapters (stripe.js/paypal.js) already classify SDK/HTTP failures and set error.retryable; the platform layer never owns transport.
 if(status>=500||status===429||status===408)return true;
 return ['ECONNRESET','ETIMEDOUT','ECONNABORTED','EAI_AGAIN','ENOTFOUND','UND_ERR_CONNECT_TIMEOUT','StripeConnectionError'].includes(String(error.code||error.type||''));
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function createProviderCheckoutRecoverably(provider,create,{customerId,intent}){
 let lastError=null;
 for(let attempt=0;attempt<3;attempt+=1){
  try{return await create();}
  catch(error){
   lastError=error;
   if(!ambiguousProviderOutcome(provider,error))throw error;
   if(attempt<2)await sleep(attempt===0?250:750);
  }
 }
 // Still ambiguous after identical idempotent retries. Establish provider truth by the exact intent id before deciding anything.
 if(provider==='stripe'){
  const found=await stripe.recoverUnattachedCheckout({customerId,intentId:intent.id});
  if(found.session)return found.session;
  const failure=new Error(CHECKOUT_UNCONFIRMED_MESSAGE);
  failure.cause=lastError;
  // Keep reservations whenever the provider could not be consulted or already holds a paid session for this intent.
  failure.keepIntentOpen=Boolean(found.unconfirmed||found.completed);
  throw failure;
 }
 const failure=new Error(CHECKOUT_UNCONFIRMED_MESSAGE);
 failure.cause=lastError;
 throw failure;
}
function providerLabel(provider){return({stripe:'Stripe',paypal:'PayPal'})[provider]||'Payment provider';}
function priceLabel(plan){return moneyFormat.formatMinor(plan.price_minor,plan.currency||'GBP');}
function requestedAccessQuantity(req){const n=Number(req.body.accessQuantity);return Number.isInteger(n)&&n>0?n:null;}
function choiceQuantity(plan){return Number(plan?.access_quantity||plan?.quantity||(plan?.variant_kind==='households'?plan?.stremio_household_network_limit:plan?.streams)||1);}
async function requestedCurrency(_req){return planPricing.platformDefaultCurrency();}
async function checkoutReadiness(){const statuses=await providerSettings.checkoutStatus();return Object.fromEntries(Object.entries(statuses).map(([provider,status])=>[provider,Boolean(status?.checkoutReady)]));}
async function assertProviderCheckoutReady(provider){const status=await providerSettings.status(provider);if(!status.checkoutReady)throw new Error(`${providerLabel(provider)} checkout is temporarily unavailable until its payment callback is configured.`);return status;}
async function validateExtensionChoice(customerId,subscriptionId,plan,option){
  if(!subscriptionId)return null;
  if(!option||option.checkout_mode!=='payment')throw new Error('Only your current paid plan can be extended. Refresh the page and try again.');
  const result=await query(`
    SELECT s.*,p.streams,p.stremio_household_network_limit,p.is_free_tier,p.is_addon,p.price_minor,p.billing_interval,
           public.subscription_access_blocked(s.customer_id,s.source,s.provider_subscription_id) AS blocked
      FROM subscriptions s
      JOIN plans p ON p.id=s.plan_id
     WHERE s.id=$1 AND s.customer_id=$2 AND s.superseded_by IS NULL
     LIMIT 1
  `,[subscriptionId,customerId]);
  const current=result.rows[0]||null;
  if(!current||String(current.plan_id)!==String(plan.id))throw new Error('The selected extension no longer matches your current plan.');
  if(current.is_free_tier||current.is_addon||Number(current.price_minor||0)<=0||String(current.billing_interval||'')==='trial')throw new Error('Only your current paid plan can be extended. Refresh the page and try again.');
  if(current.blocked)throw new Error('Resolve the current account or payment hold before buying extra time.');
  const accessEnd=new Date(current.current_period_end||0).getTime()+Math.max(0,Number(current.service_extension_days||0))*86400000;
  if(!['active','trialing','past_due','paused','cancelled'].includes(String(current.status||''))||!Number.isFinite(accessEnd)||accessEnd<=Date.now())throw new Error('Only your current paid plan can be extended. Refresh the page and try again.');
  const kind=planChange.normalizedKind(plan,option),selected=choiceQuantity(option),currentQuantity=planChange.subscriptionAccessQuantity(current,kind);
  if(Number(currentQuantity||1)!==Number(selected||1))throw new Error('The selected access allowance no longer matches your current plan.');
  return current;
}
async function existingRecurringReplacementOption(req,provider,planCode,currency,quantity,requestedMode){
  if(requestedMode!=='subscription'||!['stripe','paypal'].includes(provider))return null;
  const targetResult=await query(`SELECT * FROM plans WHERE code=$1 AND active=TRUE AND visible=TRUE AND archived_at IS NULL AND (effective_from IS NULL OR effective_from<=NOW()) AND (effective_until IS NULL OR effective_until>NOW()) AND audience IN ('direct','both') LIMIT 1`,[planCode]);
  if(!targetResult.rowCount)return null;
  const target=targetResult.rows[0],current=await planChange.currentRecurring(req.session.customerId,target);
  if(!current||current.source!==provider||String(current.plan_id)!==String(target.id))return null;
  const mapping=await planChange.replacementMapping(current,target,provider,currency,quantity);if(!mapping)return null;
  const kind=planChange.normalizedKind(target,mapping),requestedQuantity=planChange.mappingQuantity(target,mapping,quantity),currentQuantity=planChange.subscriptionAccessQuantity(current,kind);
  return requestedQuantity<=currentQuantity?mapping:null;
}
function wantsServiceCredit(req){return['on','true','1','yes'].includes(String(req.body.applyServiceCredit||'').toLowerCase());}
// The current plan's remaining time as an extension, or null when that cannot
// be sold. required lists rows the extension has to be attached to.
async function extensionConversion(customerId,plan,provider,quantity,options,required){
 const target=await samePlanRepurchase.extensionTarget(customerId,plan);
 if(!target||required.some(id=>id!==target.subscriptionId))return null;
 let option=options.find(row=>row.checkout_mode==='payment')||null;
 if(!option&&!options.length)option=(await providerPricing.getExtensionOptions(plan.code,provider,quantity)).find(row=>row.checkout_mode==='payment')||null;
 if(!option)return null;
 await validateExtensionChoice(customerId,target.subscriptionId,option,option);
 return{subscriptionId:target.subscriptionId,option};
}
// The reason travels in the checkout contract: it decides what happens if the
// paid extension can no longer be applied.
// A one-off repurchase of the current plan is normally just queued behind the
// remaining paid time. When queueing cannot protect that time it must become an
// extension or be refused here, before any intent or provider checkout. When
// queueing does protect it but the plan is full, an extension lets the holder buy.
async function repurchaseAsExtension(req,provider,planCode,quantity,requested,options){
 const customerId=req.session?.customerId;if(!customerId)return null;
 const payable=options.find(option=>option.checkout_mode==='payment');
 if(!(requested==='payment'||(!requested&&options.length===1&&Boolean(payable))))return null;
 let plan,holding;
 // A failed lookup is not a refusal: checkout creation checks again under the customer lock.
 try{plan=(await query('SELECT * FROM plans WHERE code=$1 LIMIT 1',[planCode])).rows[0];}
 catch(error){console.warn('Plan could not be read before checkout:',error.message);return null;}
 if(!plan)return null;
 try{holding=await samePlanRepurchase.assessHolding(customerId,plan.id);}
 catch(error){
  console.warn('Current access could not be assessed before checkout:',error.message);
  await samePlanRepurchase.assertNothingToProtect(customerId,plan.id,'direct_plan');
  return null;
 }
 if(holding.lifetime)throw samePlanRepurchase.refusal('LIFETIME');
 if(!holding.current)return null;
 const mustProtect=holding.unprotectedIds.length>0;
 if(!mustProtect&&options.length)return null;
 // Ordinary promo codes may apply to an extension; service credit remains separate.
 if(wantsServiceCredit(req)){
  if(mustProtect)throw samePlanRepurchase.refusal('UNPROTECTED');
  return null;
 }
 let conversion=null;
 try{conversion=await extensionConversion(customerId,plan,provider,quantity,options,holding.unprotectedIds);}
 catch(error){console.warn('Same-plan repurchase could not become an extension:',error.message);}
 if(!conversion&&mustProtect)throw samePlanRepurchase.refusal('UNPROTECTED');
 return conversion&&{...conversion,reason:mustProtect?'unprotected':'plan_full'};
}
async function withMediaLocation(req,choice){
 if(choice.extensionSubscriptionId)return choice;
 const requested=String(req.body.mediaLocation||'').trim()||null;
 if(customerServerChoice.mediaServerType(choice.plan)&&req.session?.customerId){
  const current=await planChange.currentRecurring(req.session.customerId,choice.plan);
  if(current?.media_server_id){
   const existing=await customerServerChoice.reusableAssignedServerForPlan(current,choice.plan,requested);
   if(existing)return{...choice,mediaLocation:existing.selected_location||customerServerChoice.locationLabel(existing.location)};
  }
 }
 const mediaLocation=await customerServerChoice.resolveAcquisitionLocation(choice.plan,requested,{requireSelection:true});
 return{...choice,mediaLocation};
}
async function chooseOrResolve(req,res,provider){
 if(!csrf.verify(req))throw new Error('Invalid or expired security token');
 await commerce.assertOpen();
 const planCode=String(req.body.planCode||'').trim();if(!planCode)throw new Error('Plan is required');
 const currency=await requestedCurrency(req),quantity=requestedAccessQuantity(req);
 let extensionSubscriptionId=String(req.body.extensionSubscriptionId||'').trim()||null,requested=extensionSubscriptionId?'payment':(['payment','subscription'].includes(req.body.checkoutMode)?req.body.checkoutMode:null);
 let options=await providerPricing.getProviderOptions(planCode,provider,currency,quantity);
 if(extensionSubscriptionId&&!options.length)options=await providerPricing.getExtensionOptions(planCode,provider,quantity);
 let repurchaseReason=null;
 if(!extensionSubscriptionId){const repurchase=await repurchaseAsExtension(req,provider,planCode,quantity,requested,options);if(repurchase){extensionSubscriptionId=repurchase.subscriptionId;repurchaseReason=repurchase.reason;requested='payment';options=[repurchase.option];}}
 if(extensionSubscriptionId&&options.length&&!options.some(option=>option.checkout_mode==='payment')){
   const priced=options[0];
   options=[{...priced,checkout_mode:'payment',external_id:null,provider_mapping_id:null}];
 }
 if(!options.length){const replacement=await existingRecurringReplacementOption(req,provider,planCode,currency,quantity,requested);if(replacement)options=[replacement];}
 if(!options.length)throw new Error(`This plan is not configured for ${providerLabel(provider)} in ${currency}`);
 if(requested){
  const match=options.find(option=>option.checkout_mode===requested);if(!match)throw new Error(`That payment type is not available for this plan in ${currency}`);
  if(provider==='paypal'&&requested==='subscription'&&req.body.discountCode)throw new Error('PayPal discount codes currently apply only to one-time payments');
  if(extensionSubscriptionId)await validateExtensionChoice(req.session.customerId,extensionSubscriptionId,match,match);
  return withMediaLocation(req,{mode:requested,planCode,currency,options,plan:match,accessQuantity:choiceQuantity(match),accessVariantKind:match.variant_kind||null,extensionSubscriptionId,repurchaseReason});
 }
 if(options.length===1){if(extensionSubscriptionId)await validateExtensionChoice(req.session.customerId,extensionSubscriptionId,options[0],options[0]);return withMediaLocation(req,{mode:options[0].checkout_mode,planCode,currency,options,plan:options[0],accessQuantity:choiceQuantity(options[0]),accessVariantKind:options[0].variant_kind||null,extensionSubscriptionId,repurchaseReason});}
 await runtimeSettings.ensureLoaded();const first=options[0];
 const mediaLocation=await customerServerChoice.resolveAcquisitionLocation(first,req.body.mediaLocation||null,{requireSelection:true});
 res.render('customer/payment-choice',{siteName:runtimeSettings.siteName(),provider,planCode,planName:first.name,priceLabel:priceLabel(first),options,currency,accessQuantity:choiceQuantity(first),accessVariantKind:first.variant_kind||null,discountCode:String(req.body.discountCode||'').trim().slice(0,40),mediaLocation,csrfToken:csrf.token(req)});return null;
}
async function stateUrl(req,path,intent){const url=new URL(await operations.absoluteUrl(req,path));url.searchParams.set('checkout_intent',intent.id);url.searchParams.set('checkout_state',intent.nonce);return url.toString();}
async function stripeSuccessUrl(req,intent){return `${await stateUrl(req,'/account/stripe/return',intent)}&session_id={CHECKOUT_SESSION_ID}`;}
function commercialSnapshot(choice,provider,discount=null){const p=choice.plan,variantKind=choice.accessVariantKind||p.variant_kind||null,quantity=choice.accessQuantity||choiceQuantity(p);return{kind:choice.extensionSubscriptionId?'subscription_extension':'direct_plan',extensionSubscriptionId:choice.extensionSubscriptionId||null,repurchaseReason:choice.repurchaseReason||null,planId:p.id,planPriceId:p.plan_price_id||null,planCode:p.code,planName:p.name,accessVariantId:p.access_variant_id||null,accessVariantKind:variantKind,accessQuantity:quantity,priceMinor:Number(p.price_minor||0),currency:String(p.currency||'').toUpperCase(),billingInterval:p.billing_interval,durationDays:Number(p.duration_days||30),streams:variantKind==='streams'?quantity:Number(p.streams||1),stremioHouseholdNetworkLimit:variantKind==='households'?quantity:Number(p.stremio_household_network_limit||1),allowDownloads:Boolean(p.allow_downloads),allowVideoTranscoding:Boolean(p.allow_video_transcoding),allowAudioTranscoding:Boolean(p.allow_audio_transcoding),allowLiveTv:Boolean(p.allow_live_tv),allowLiveTvManagement:Boolean(p.allow_live_tv_management),serverClass:p.server_class,requestMovieQuotaLimit:p.request_movie_quota_limit==null?null:Number(p.request_movie_quota_limit),requestMovieQuotaDays:p.request_movie_quota_days==null?null:Number(p.request_movie_quota_days),requestTvQuotaLimit:p.request_tv_quota_limit==null?null:Number(p.request_tv_quota_limit),requestTvQuotaDays:p.request_tv_quota_days==null?null:Number(p.request_tv_quota_days),mediaLocation:choice.mediaLocation||null,provider,checkoutMode:choice.mode,providerMappingId:p.external_id||null,providerMappingRecordId:p.provider_mapping_id||null,discountCodeId:discount?.discount?.id||null,discountCode:discount?.discount?.code||null,discountedMinor:discount?.discountedMinor??Number(p.price_minor||0),discountReservationId:discount?.reservation?.id||null};}
async function livePrimaryRows(customerId){return(await query(`SELECT s.id,s.source,s.provider_subscription_id,s.service_type_snapshot,p.service_type,p.name,p.is_free_tier FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.customer_id=$1 AND COALESCE(p.is_addon,FALSE)=FALSE AND s.superseded_by IS NULL AND s.starts_at<=NOW() AND s.status IN('active','trialing','past_due','paused') AND s.current_period_end>NOW()`,[customerId])).rows;}
async function overlappingRecurring(customerId,target){const rows=await livePrimaryRows(customerId);return rows.filter(row=>serviceScope.overlaps(row,target)&&((row.source==='stripe'&&/^sub_/i.test(String(row.provider_subscription_id||'')))||(row.source==='paypal'&&/^I-/i.test(String(row.provider_subscription_id||'')))));}
async function resumeExistingCheckout(customerId,provider,choice,discountCode){
 const existing=await intents.getOutstandingForOwner('customer',customerId);
 if(!existing)return null;

 const samePlan=String(existing.plan_id||'')===String(choice.plan.id||'');
 const samePrice=!existing.plan_price_id||!choice.plan.plan_price_id||
   String(existing.plan_price_id)===String(choice.plan.plan_price_id);
 const existingExtension=String(existing.commercial_snapshot?.extensionSubscriptionId||'');
 const requestedExtension=String(choice.extensionSubscriptionId||'');
 const sameLocation=String(existing.commercial_snapshot?.mediaLocation||'')===String(choice.mediaLocation||'');
 const sameTarget=existing.provider===provider&&
   existing.checkout_mode===choice.mode&&samePlan&&samePrice&&sameLocation&&existingExtension===requestedExtension&&
   discounts.normalizeCode(existing.commercial_snapshot?.discountCode)===discounts.normalizeCode(discountCode);

 if(sameTarget&&existing.provider_checkout_id){
  let resumed=null;

  if(provider==='paypal'&&choice.mode==='subscription'){
   resumed=await paypal.resumeCheckout(existing.provider_checkout_id);
  }else if(provider==='stripe'){
   resumed=await stripe.resumeCheckout(existing.provider_checkout_id);
  }

  if(resumed)return resumed;

  const stillOutstanding=await intents.getOutstandingForOwner('customer',customerId);
  if(!stillOutstanding)return null;
 }

 // An earlier attempt for this same target whose creation outcome was lost: ask Stripe for the session by its exact intent id.
 if(sameTarget&&provider==='stripe'&&!existing.provider_checkout_id&&existing.state==='open'){
  const found=await stripe.recoverUnattachedCheckout({customerId,intentId:existing.id});
  if(found.session){await intents.attachProviderCheckout(existing.id,found.session.id);return{...found.session,resumed:true};}
  if(found.none){
   // Stripe confirms nothing exists for that intent, so nothing can be paid: release it and let a fresh checkout start.
   await intents.cancelForOwner('customer',customerId);
   const stillOutstanding=await intents.getOutstandingForOwner('customer',customerId);
   if(!stillOutstanding)return null;
  }
 }

 // Stripe Checkout Sessions can be made conclusively non-payable. When the
 // customer deliberately chooses a different checkout target/provider, expire
 // the old open Stripe Session first; only then release the local lock.
 if(!sameTarget&&existing.provider==='stripe'&&existing.provider_checkout_id){
  try{
   const abandoned=await stripe.abandonCheckout(existing.provider_checkout_id);
   if(abandoned?.internal)return abandoned;
   if(abandoned?.terminal){
    const stillOutstanding=await intents.getOutstandingForOwner('customer',customerId);
    if(!stillOutstanding)return null;
   }
  }catch(_){
   // Preserve the existing checkout lock when Stripe cannot prove terminal state.
  }
 }

 // PayPal holds an attached checkout for hours. Ask PayPal where it stands: a payment the customer already approved for this
 // same purchase is finished here, one that was never collected is released so they can start the checkout they actually
 // want. Anything uncertain keeps the lock.
 if(existing.provider==='paypal'&&existing.provider_checkout_id&&!existing.provider_terminal_at){
  try{
   const abandoned=await paypal.abandonCheckout(existing.provider_checkout_id,{completeApproved:sameTarget});
   if(abandoned?.internal)return abandoned;
   if(abandoned?.terminal){
    const stillOutstanding=await intents.getOutstandingForOwner('customer',customerId);
    if(!stillOutstanding)return null;
   }
  }catch(_){
   // Preserve the existing checkout lock when PayPal cannot prove the checkout is unpaid.
  }
 }

 throw new Error(`An existing ${providerLabel(existing.provider)} checkout is still awaiting completion. Continue that checkout, or cancel it from your account page, before starting another one.`);
}
async function begin(req,res,provider){
 await assertProviderCheckoutReady(provider);
 const choice=await chooseOrResolve(req,res,provider);if(!choice||res.headersSent)return null;
 const resumed=await resumeExistingCheckout(req.session.customerId,provider,choice,req.body.discountCode);if(resumed)return resumed;
 const wantsCredit=wantsServiceCredit(req);
 if(choice.extensionSubscriptionId&&wantsCredit)throw new Error('Service credit cannot be used for a same-plan access extension.');
 if(wantsCredit&&provider==='paypal'&&choice.mode==='subscription')throw new Error('Service credit cannot be combined with a recurring PayPal subscription. Use Stripe, a one-time PayPal option, or full service credit.');
 let creditTransferRequired=false;
 const creditConflictMessage=`Mixed service-credit checkout is for activating a new ${serviceScope.label(choice.plan)} service. End the current overlapping service before applying credit to a new provider checkout.`;
 if(wantsCredit){
  const conflict=(await livePrimaryRows(req.session.customerId)).find(row=>serviceScope.overlaps(row,choice.plan)&&!serviceScope.isFreeTier(row));
  if(conflict){
   if(provider!=='stripe'||choice.mode!=='subscription'||!paidValueTransfer.enabled()||(await overlappingRecurring(req.session.customerId,choice.plan)).length)throw new Error(creditConflictMessage);
   creditTransferRequired=true;
  }
 }
 if(choice.mode==='subscription'&&!wantsCredit){const recurring=await overlappingRecurring(req.session.customerId,choice.plan);if(recurring.length){if(String(req.body.discountCode||'').trim())throw new Error(PROMO_NOT_APPLICABLE_TO_PLAN_CHANGE);const changed=await planChange.requestChange({customerId:req.session.customerId,targetPlanCode:choice.planCode,targetCurrency:choice.currency,targetAccessQuantity:choice.accessQuantity,targetVariantKind:choice.accessVariantKind,mediaLocation:choice.mediaLocation||null,timing:req.body.changeTiming||'auto',actorUserId:req.session.customerUserId});if(changed.handled)return{internal:true,message:changed.message};throw new Error(`You already have recurring ${serviceScope.label(choice.plan)} access. Manage or cancel that service before starting another recurring subscription.`);}}
 const checkoutTtlMinutes=intents.providerMaxTtl(provider);
 const intent=await intents.createIntent({scope:'customer',customerId:req.session.customerId,planId:choice.plan.id,planPriceId:choice.plan.plan_price_id,provider,checkoutMode:choice.mode,ttlMinutes:checkoutTtlMinutes,commercialSnapshot:commercialSnapshot(choice,provider)});
 try{
  if(creditTransferRequired&&!intent.paid_value_transfer_snapshot)throw new Error(creditConflictMessage);
  let reservation=null;
  if(req.body.discountCode)reservation=await discounts.reserveForIntent({code:req.body.discountCode,planCode:choice.planCode,customerId:req.session.customerId,checkoutIntentId:intent.id,baseMinor:Number(choice.plan.price_minor||0),currency:choice.currency,ttlMinutes:checkoutTtlMinutes});
  let snapshot={...commercialSnapshot(choice,provider,reservation),mediaServerId:intent.commercial_snapshot?.mediaServerId||null},grossDue=Number((snapshot.discountedMinor??snapshot.priceMinor)||0),serviceCreditMinor=0;
  const preparedStripeTransfer=Boolean(intent.paid_value_transfer_snapshot)&&provider==='stripe'&&choice.mode==='subscription';
  if(wantsCredit&&(grossDue>50||(preparedStripeTransfer&&grossDue>0))){const creditTtl=provider==='paypal'?7*60*60*1000:70*60*1000;const credit=await serviceCreditReservations.reserveForIntent({customerId:req.session.customerId,checkoutIntentId:intent.id,currency:choice.currency,maxAmountMinor:preparedStripeTransfer?grossDue:grossDue-50,minimumCashMinor:preparedStripeTransfer?50:0,expiresAt:new Date(Date.now()+creditTtl)});serviceCreditMinor=Number(credit.amountMinor||0);}
  const providerDue=Math.max(0,grossDue-serviceCreditMinor);
  if(intent.paid_value_transfer_snapshot)paidValueTransfer.assertChargeSupported({providerDue,serviceCreditMinor,grossDue,discountCodeId:snapshot.discountCodeId});
  snapshot={...snapshot,grossDiscountedMinor:grossDue,serviceCreditMinor,serviceCreditCurrency:serviceCreditMinor?choice.currency:null,discountedMinor:providerDue};
  const updated=await query(`UPDATE billing_checkout_intents SET commercial_snapshot=$2::jsonb,updated_at=NOW() WHERE id=$1 RETURNING commercial_snapshot,expires_at`,[intent.id,JSON.stringify(snapshot)]);intent.commercial_snapshot=updated.rows[0]?.commercial_snapshot||snapshot;intent.expires_at=updated.rows[0]?.expires_at||intent.expires_at;

  if(providerDue===0&&choice.mode==='payment'){
   await zeroValueCheckout.activateFullyDiscountedPayment({customerId:req.session.customerId,intentId:intent.id,nonce:intent.nonce,provider});
   return{internal:true,message:choice.extensionSubscriptionId?'Your promo covered the full extension price. The purchased time has been added to your existing access.':'Your promo covered the full price. Your access has been activated without sending you to a payment provider.'};
  }
  if(provider==='stripe'){
   const portal=await customers.getCustomerPortal(req.session.customerId);
   const stripeFinalAmount=providerDue===0&&choice.mode==='subscription'&&req.body.discountCode&&!preparedStripeTransfer?null:providerDue;
   const checkout=await createProviderCheckoutRecoverably('stripe',async()=>stripe.createCheckout({customerId:req.session.customerId,planCode:choice.planCode,checkoutMode:choice.mode,email:portal?.customer?.login_email||portal?.customer?.email,discountCode:req.body.discountCode||null,successUrl:await stripeSuccessUrl(req,intent),cancelUrl:await stateUrl(req,'/account/checkout/cancel',intent),idempotencyKey:intent.id,commercialSnapshot:intent.commercial_snapshot,resolvedPlan:choice.plan,finalAmountMinor:stripeFinalAmount,allowZeroInitialRecurring:preparedStripeTransfer,checkoutExpiresAt:intent.expires_at}),{customerId:req.session.customerId,intent});
   await intents.attachProviderCheckout(intent.id,checkout.id);return checkout;
  }
  const checkout=await createProviderCheckoutRecoverably('paypal',async()=>paypal.createCheckout({customerId:req.session.customerId,planCode:choice.planCode,checkoutMode:choice.mode,discountCode:req.body.discountCode||null,returnUrl:await stateUrl(req,'/account/paypal/return',intent),cancelUrl:await stateUrl(req,'/account/checkout/cancel',intent),idempotencyKey:intent.id,checkoutIntentId:intent.id,commercialSnapshot:intent.commercial_snapshot,resolvedPlan:choice.plan,finalAmountMinor:providerDue}),{customerId:req.session.customerId,intent});
  await intents.attachProviderCheckout(intent.id,checkout.id);return checkout;
 }catch(error){if(!error?.keepIntentOpen)await intents.consume({intentId:intent.id,nonce:intent.nonce,state:'failed',scope:'customer',provider,ownerId:req.session.customerId}).catch(soft('platform/flexible-checkout intents.consume'));throw error;}
}
async function finish(req,res,provider){const checkout=await begin(req,res,provider);if(!checkout||res.headersSent)return;if(checkout.internal)return res.redirect('/account?message='+encodeURIComponent(checkout.message));return res.redirect(303,checkout.url);}
function createFlexibleCheckoutRouter(){const router=express.Router();router.use(async(_req,_res,next)=>{try{await providerSettings.ensureLoaded();return next();}catch(error){return next(error);}});router.get('/account/checkout/readiness',checkoutBurstLimit,checkoutReadLimit,requireCustomer,async(_req,res)=>{try{return res.json(await checkoutReadiness());}catch(_){return res.status(503).json({stripe:false,paypal:false});}});router.post('/account/checkout/stripe',checkoutBurstLimit,checkoutStartLimit,requireCustomer,async(req,res)=>{try{return await finish(req,res,'stripe');}catch(error){return checkoutErrorRedirect(res,error,'Stripe checkout start failed','Stripe checkout could not be started.');}});router.post('/account/checkout/paypal',checkoutBurstLimit,checkoutStartLimit,requireCustomer,async(req,res)=>{try{return await finish(req,res,'paypal');}catch(error){return checkoutErrorRedirect(res,error,'PayPal checkout start failed','PayPal checkout could not be started.');}});router.get('/account/checkout/cancel',checkoutBurstLimit,checkoutActionLimit,requireCustomer,async(req,res)=>{try{await intents.consume({intentId:String(req.query.checkout_intent||''),nonce:String(req.query.checkout_state||''),state:'cancelled',scope:'customer',ownerId:req.session.customerId});return res.redirect('/account?error='+encodeURIComponent('Checkout cancelled.'));}catch(error){return checkoutErrorRedirect(res,error,'Checkout cancel failed','Checkout could not be cancelled.');}});router.post('/account/checkout/cancel-open',checkoutBurstLimit,checkoutActionLimit,requireCustomer,async(req,res)=>{if(!csrf.verify(req))return res.redirect('/account?error='+encodeURIComponent('Invalid or expired security token'));try{const open=await intents.getOutstandingForOwner('customer',req.session.customerId);if(open?.provider_checkout_id&&!open?.provider_terminal_at){if(open.provider==='stripe'){const abandoned=await stripe.abandonCheckout(open.provider_checkout_id);if(abandoned?.internal)return res.redirect('/account?message='+encodeURIComponent(abandoned.message));if(abandoned?.terminal)return res.redirect('/account?message='+encodeURIComponent('Your in-progress Stripe checkout was cancelled. You can start again below.'));}if(open.provider==='paypal'){const abandoned=await paypal.abandonCheckout(open.provider_checkout_id);if(abandoned?.internal)return res.redirect('/account?message='+encodeURIComponent(abandoned.message));if(abandoned?.terminal)return res.redirect('/account?message='+encodeURIComponent('Your in-progress PayPal checkout was cancelled. You can start again below.'));}throw new Error(`An existing ${providerLabel(open.provider)} checkout has already been created with the payment provider and PayPal cannot confirm it is unpaid yet. Continue that checkout instead of cancelling it locally.`);}const cancelled=await intents.cancelForOwner('customer',req.session.customerId);return res.redirect('/account?message='+encodeURIComponent(cancelled?'Your in-progress checkout was cancelled. You can start again below.':'No in-progress checkout was found.'));}catch(error){return checkoutErrorRedirect(res,error,'Checkout cancel-open failed','Your in-progress checkout could not be cancelled.');}});return router;}
module.exports={CHECKOUT_UNCONFIRMED_MESSAGE,ambiguousProviderOutcome,createProviderCheckoutRecoverably,PROMO_NOT_APPLICABLE_TO_PLAN_CHANGE,checkoutBurstLimit,repurchaseAsExtension,withMediaLocation,createFlexibleCheckoutRouter,providerLabel,priceLabel,requireCustomer,stateUrl,stripeSuccessUrl,commercialSnapshot,requestedCurrency,requestedAccessQuantity,choiceQuantity,checkoutReadiness,assertProviderCheckoutReady,existingRecurringReplacementOption,livePrimaryRows,overlappingRecurring,CHECKOUT_SAFE};
