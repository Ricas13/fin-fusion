'use strict';

const { soft } = require('../platform/soft-failure');
const crypto = require('crypto');
const { query } = require('../db');
const lifecycle = require('./lifecycle');
const providerPricing = require('./provider-plan-pricing');
const discounts = require('./discounts');
const incidents = require('./incidents');
const failedRenewals = require('./failed-renewals');
const reconciliation = require('./incident-reconciliation');
const checkoutIntents = require('./checkout-intents');
const providerSettings = require('./provider-settings');
const planChangeResolution = require('./plan-change-resolution');
const providerHttp = require('./provider-http');
const providerLifecycleState = require('./provider-lifecycle-state');
const runtimeSettings = require('../platform/runtime-settings');
const referrals = require('../referrals');
const livePaypalHistory = require('./live-paypal-payment-history');
const financialState = require('./provider-financial-state');

let cachedToken=null,cachedUntil=0,cachedCredentialKey=null;
function enabled(){const cfg=providerSettings.peek('paypal');return Boolean(cfg?.clientId&&cfg?.clientSecret);}
// operational(): credentials exist, whether or not new checkouts are allowed. Used by webhooks and settlement so a provider switched off for new sales still settles existing payments.
function operational(){const cfg=providerSettings.peekOperational('paypal');return Boolean(cfg?.clientId&&cfg?.clientSecret);}
function baseUrl(config){return config?.environment==='live'?'https://api-m.paypal.com':'https://api-m.sandbox.paypal.com';}
function paypalHttpError(response,payload,requestId,prefix='PayPal HTTP'){const detail=typeof payload==='object'?payload?.message||payload?.name||payload?.error_description:payload;const error=providerHttp.responseError('paypal',response,payload,requestId,`${prefix} ${response.status}: ${detail||'request failed'}`);error.message=`${prefix} ${response.status}: ${detail||'request failed'}`;return error;}
async function accessToken(){const config=await providerSettings.get('paypal');if(!config.clientId||!config.clientSecret)throw new Error('PayPal is not configured');const credentialKey=`${config.environment||'sandbox'}:${config.clientId}:${config.clientSecret}`;if(cachedCredentialKey!==credentialKey){cachedToken=null;cachedUntil=0;cachedCredentialKey=credentialKey;}if(cachedToken&&Date.now()<cachedUntil-60000)return{token:cachedToken,config};const basic=Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64'),{response,data:payload,requestId}=await providerHttp.fetchJson('paypal',`${baseUrl(config)}/v1/oauth2/token`,{method:'POST',headers:{Authorization:`Basic ${basic}`,'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:'grant_type=client_credentials'});if(!response.ok||!payload.access_token)throw paypalHttpError(response,payload,requestId,'PayPal OAuth failed:');cachedToken=payload.access_token;cachedUntil=Date.now()+Number(payload.expires_in||300)*1000;return{token:cachedToken,config};}
async function api(path,{method='GET',body=null,requestId=null}={}){const{token,config}=await accessToken(),result=await providerHttp.fetchJson('paypal',`${baseUrl(config)}${path}`,{method,headers:{Authorization:`Bearer ${token}`,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{}),...(requestId?{'PayPal-Request-Id':requestId}:{})},...(body?{body:JSON.stringify(body)}:{})}),payload=result.data;if(!result.response.ok)throw paypalHttpError(result.response,payload,result.requestId);return payload||{};}
function customId(customerId,planId,discountCodeId=null){return discountCodeId?`${customerId}:${planId}:${discountCodeId}`:`${customerId}:${planId}`;}
function parseCustomId(value){const match=String(value||'').match(/^([0-9a-f-]{36}):([0-9a-f-]{36})(?::([0-9a-f-]{36}))?$/i);return match?{customerId:match[1],planId:match[2],discountCodeId:match[3]||null}:null;}
function approvalUrl(payload){return(Array.isArray(payload?.links)?payload.links:[]).find(l=>['approve','payer-action'].includes(l.rel))?.href||null;}
async function createCheckout({customerId,planCode,returnUrl,cancelUrl,discountCode=null,checkoutMode=null,idempotencyKey=null,resolvedPlan=null,currency=null,finalAmountMinor=null,commercialSnapshot=null,checkoutIntentId=null}){const plan=resolvedPlan||await providerPricing.getProviderPlan(planCode,'paypal',checkoutMode,currency);if(!plan)throw new Error('This plan is not configured for the selected PayPal payment type and currency');const providerRequestId=idempotencyKey?String(idempotencyKey):crypto.randomUUID();await runtimeSettings.ensureLoaded().catch(()=>{});const brandName=runtimeSettings.siteName(),baseMinor=Number(plan.price_minor||0),finalMinor=finalAmountMinor==null?null:Number(finalAmountMinor);if(finalMinor!=null&&(!Number.isInteger(finalMinor)||finalMinor<1||finalMinor>baseMinor))throw new Error('Adjusted PayPal checkout amount is invalid.');if(plan.checkout_mode==='subscription'){if(!plan.external_id)throw new Error('This PayPal recurring option has no Billing Plan ID');if(finalMinor!=null&&finalMinor!==baseMinor)throw new Error('Service credit cannot be combined with a recurring PayPal subscription. Use Stripe, a one-time PayPal option, or full service credit.');if(discountCode)throw new Error('Discount codes are not supported for PayPal subscriptions yet. Use Stripe or a one-time PayPal payment.');const subscription=await api('/v1/billing/subscriptions',{method:'POST',requestId:providerRequestId,body:{plan_id:plan.external_id,custom_id:customId(customerId,plan.id),application_context:{brand_name:brandName,shipping_preference:'NO_SHIPPING',user_action:'SUBSCRIBE_NOW',return_url:returnUrl,cancel_url:cancelUrl}}}),url=approvalUrl(subscription);if(!url)throw new Error('PayPal did not return a subscription approval URL');return{id:subscription.id,url,mode:'subscription'};}let amountMinor=finalMinor!=null?finalMinor:baseMinor,discount=null,discountId=commercialSnapshot?.discountCodeId||null;if(finalMinor==null&&discountCode){discount=await discounts.validateForCheckout({code:discountCode,planId:plan.id,planCode,customerId});if(discount.discount_type==='fixed'&&discount.currency&&String(discount.currency).toUpperCase()!==String(plan.currency).toUpperCase())throw new Error("That discount code's currency does not match this plan");amountMinor=discounts.computeDiscountedMinor(amountMinor,discount);discountId=discount.id;}const value=(amountMinor/100).toFixed(2),order=await api('/v2/checkout/orders',{method:'POST',requestId:providerRequestId,body:{intent:'CAPTURE',purchase_units:[{...(checkoutIntentId?{reference_id:String(checkoutIntentId)}:{}),custom_id:customId(customerId,plan.id,discountId),description:plan.name,amount:{currency_code:String(plan.currency).toUpperCase(),value}}],payment_source:{paypal:{experience_context:{brand_name:brandName,shipping_preference:'NO_SHIPPING',user_action:'PAY_NOW',return_url:returnUrl,cancel_url:cancelUrl}}}}}),url=approvalUrl(order);if(!url)throw new Error('PayPal did not return an order approval URL');return{id:order.id,url,mode:'payment'};}
function uuidOrNull(value){const text=String(value||'').trim();return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)?text:null;}
function paypalMinor(amount){const value=Number(amount?.value);return Number.isFinite(value)?Math.round(value*100):null;}
async function resolveRecordedPlanChange(mapping,providerSubscriptionId){return planChangeResolution.resolveAwaitingCheckout({customerId:mapping.customerId,planId:mapping.planId,provider:'paypal',providerSubscriptionId});}
async function getCapture(captureId){return api(`/v2/payments/captures/${encodeURIComponent(captureId)}`);}
async function recordCompletedCapture(capture,{customerId,providerCustomerId=null,eventId=null,reconciliation=false}={}){return livePaypalHistory.recordCapture(capture,{customerId,providerCustomerId,eventId,reconciliation,fetchCapture:getCapture});}
async function activateCompletedOrder(order){if(!order?.id||order.status!=='COMPLETED')throw new Error(`PayPal order is ${order?.status||'not completed'}`);const unit=order.purchase_units?.[0],mapping=parseCustomId(unit?.custom_id);if(!mapping)throw new Error('PayPal order is missing internal purchase metadata');const capture=unit?.payments?.captures?.[0];if(!capture?.id)throw new Error(`PayPal order ${order.id} is completed but does not contain a capture ID.`);const providerId=capture.id,payerId=order.payer?.payer_id||null,amount=capture.amount||unit?.amount||{};const contract=await checkoutIntents.verifiedProviderContract({provider:'paypal',providerCheckoutId:order.id,scope:'customer',ownerId:mapping.customerId,planId:mapping.planId,checkoutMode:'payment',checkoutIntentId:uuidOrNull(unit?.reference_id),amountMinor:paypalMinor(amount),currency:amount.currency_code});if(mapping.discountCodeId&&contract.snapshot.discountCodeId&&String(mapping.discountCodeId)!==String(contract.snapshot.discountCodeId))throw new Error('PayPal discount metadata does not match the checkout contract.');await livePaypalHistory.assertCaptureOwner(providerId,mapping.customerId);const existingCapture=await query(`SELECT customer_id FROM subscriptions WHERE source='paypal' AND provider_subscription_id=$1 LIMIT 1`,[providerId]);const activationPayerId=existingCapture.rowCount?null:payerId;// Settlement order matters. 1) Record the authoritative provider capture so the money is durably known locally. 2) Activate the entitlement, which atomically redeems the promo reservation and debits service credit. 3) Only then mark the checkout intent completed. If any step fails, the intent stays open and the capture is on record, so the provider-checkout recovery job re-runs this same idempotent function until the entitlement exists. Completing first would consume reservations for a payment that never received access.
await recordCompletedCapture(capture,{customerId:mapping.customerId,providerCustomerId:payerId});const activated=await lifecycle.activatePurchase({customerId:mapping.customerId,planId:mapping.planId,provider:'paypal',providerCustomerId:activationPayerId,providerSubscriptionId:providerId,providerStatus:'active',commercialSnapshot:contract.snapshot});await checkoutIntents.completeVerifiedProvider('paypal',order.id,'completed');await resolveRecordedPlanChange(mapping,providerId);return activated;}
async function captureOrder(orderId){let order=await api(`/v2/checkout/orders/${encodeURIComponent(orderId)}`);if(order.status!=='COMPLETED'){const intent=await checkoutIntents.findProviderIntent('paypal',orderId);if(!intent||intent.state!=='open')throw Object.assign(new Error(`PayPal capture refused for ${orderId}: local checkout intent is ${intent?.state||'missing'}.`),{code:'PAYPAL_CAPTURE_REFUSED',intentState:intent?.state||'missing'});await api(`/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,{method:'POST',requestId:`capture-${orderId}`,body:{}});order=await api(`/v2/checkout/orders/${encodeURIComponent(orderId)}`);}return activateCompletedOrder(order);}
// PayPal refused this order for good (declined card, approval lapsed): no money moved and asking again cannot change that.
function captureDeclined(error){return Number(error?.status)===422&&!error?.retryable;}
async function getOrder(orderId){return api(`/v2/checkout/orders/${encodeURIComponent(orderId)}`);}
function captureOrderId(resource){return resource?.supplementary_data?.related_ids?.order_id||resource?.related_ids?.order_id||resource?.order_id||null;}
async function getSubscription(subscriptionId){return api(`/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`);}
async function resumeCheckout(subscriptionId){
  const id=String(subscriptionId||'').trim();
  if(!/^I-/i.test(id))return null;

  const subscription=await getSubscription(id),status=paypalStatus(subscription.status);

  if(status==='APPROVAL_PENDING'){
    const url=approvalUrl(subscription);
    if(!url)throw new Error('PayPal checkout is awaiting approval but no approval URL is available.');
    return{id:subscription.id,url,mode:'subscription',resumed:true,status};
  }

  if(status==='ACTIVE'){
    await activateSubscription(subscription.id);
    return{internal:true,message:'Payment confirmed. Your access has been updated.'};
  }

  // Approved by the payer, not yet started by PayPal: nothing is left for the customer to do.
  if(status==='APPROVED')return{internal:true,message:'Your PayPal subscription is approved. Your access will appear automatically as soon as PayPal confirms the first payment.'};

  if(paypalTerminal(status)){
    await checkoutIntents.completeVerifiedProvider('paypal',subscription.id,'cancelled');
    return null;
  }

  return null;
}
// Settles or frees an attached PayPal checkout when the customer comes back to the store.
//  - Already paid: activate it.
//  - One-time order the payer APPROVED but that was never collected (they closed the tab before returning): when the customer
//    asks for the same purchase again (completeApproved) it is collected on the spot, because they already said yes to it.
//    When they pick something else, or cancel, nothing has been charged yet, so the order is released instead.
//  - Unpaid: release, so the customer never waits out the 7-hour provider hold.
//  - Anything PayPal cannot confirm keeps the lock.
// A released order can no longer be captured (captureOrder requires an open local intent). The order is read again after an
// approved release, so a capture that was already in flight is activated rather than lost.
// Dependencies are injectable only so the decision table can be tested without PayPal.
async function abandonCheckout(providerCheckoutId,deps={}){
  const id=String(providerCheckoutId||'').trim();
  if(!id)return null;
  const fetchSubscription=deps.getSubscription||getSubscription;
  const fetchOrder=deps.getOrder||getOrder;
  const activateSub=deps.activateSubscription||activateSubscription;
  const activateOrder=deps.activateCompletedOrder||activateCompletedOrder;
  const capture=deps.captureOrder||captureOrder;
  const release=deps.release||(()=>checkoutIntents.completeVerifiedProvider('paypal',id,'cancelled'));
  const done=async()=>{await release();return{terminal:true};};
  const confirmed={internal:true,message:'Payment confirmed. Your access has been updated.'};
  const missing=error=>Number(error?.status)===404;

  if(/^I-/i.test(id)){
    let subscription;
    try{subscription=await fetchSubscription(id);}catch(error){if(missing(error))return done();throw error;}
    const status=paypalStatus(subscription?.status);
    if(status==='ACTIVE'){await activateSub(subscription.id);return confirmed;}
    if(status==='APPROVAL_PENDING'||paypalTerminal(status))return done();
    return null;
  }

  let order;
  try{order=await fetchOrder(id);}catch(error){if(missing(error))return done();throw error;}
  const status=String(order?.status||'').toUpperCase();
  if(status==='COMPLETED'){await activateOrder(order);return confirmed;}
  if(status==='APPROVED'){
    if(deps.completeApproved){
      try{await capture(id);return confirmed;}
      catch(error){if(!captureDeclined(error))throw error;}
    }
    const released=await done();
    const latest=await fetchOrder(id).catch(soft('payments/paypal fetchOrder', ()=>null));
    if(String(latest?.status||'').toUpperCase()==='COMPLETED'){await activateOrder(latest);return confirmed;}
    return released;
  }
  if(['CREATED','SAVED','PAYER_ACTION_REQUIRED','VOIDED'].includes(status))return done();
  return null;
}
function storedSubscriptionSnapshot(row){if(!row)return null;const durationDays=Number(row.duration_days_snapshot),priceMinor=Number(row.price_minor_snapshot);if(!row.plan_code_snapshot||!row.plan_name_snapshot||!row.currency_snapshot||!row.billing_interval_snapshot||!Number.isInteger(durationDays)||durationDays<1||!Number.isInteger(priceMinor)||priceMinor<0)return null;return{kind:'direct_plan',provider:'paypal',planId:row.plan_id,planPriceId:row.plan_price_id_snapshot||null,planCode:row.plan_code_snapshot,planName:row.plan_name_snapshot,priceMinor,discountedMinor:priceMinor,currency:String(row.currency_snapshot).toUpperCase(),billingInterval:row.billing_interval_snapshot,durationDays,checkoutMode:'subscription',providerMappingId:row.provider_mapping_external_id_snapshot||row.provider_price_id_snapshot||null,providerMappingRecordId:row.provider_mapping_id_snapshot||null,legacyStoredContract:true};}
async function immutableSubscriptionContract(subscription,mapping){const intent=await checkoutIntents.findProviderIntent('paypal',subscription.id);if(intent){const contract=await checkoutIntents.verifiedProviderContract({provider:'paypal',providerCheckoutId:subscription.id,scope:'customer',ownerId:mapping.customerId,planId:mapping.planId,checkoutMode:'subscription',providerMappingId:subscription.plan_id});return contract.snapshot;}const existing=await query(`SELECT customer_id,plan_id,plan_price_id_snapshot,provider_mapping_id_snapshot,provider_mapping_external_id_snapshot,provider_price_id_snapshot,plan_name_snapshot,plan_code_snapshot,price_minor_snapshot,currency_snapshot,billing_interval_snapshot,duration_days_snapshot,commercial_snapshot FROM subscriptions WHERE source='paypal' AND provider_subscription_id=$1 LIMIT 1`,[subscription.id]);if(!existing.rowCount)throw new Error('PayPal subscription has no matching checkout intent; activation was refused without an immutable local contract.');const row=existing.rows[0];if(String(row.customer_id)!==String(mapping.customerId)||String(row.plan_id)!==String(mapping.planId))throw new Error('PayPal subscription metadata does not match the existing local subscription contract.');const commercial=row.commercial_snapshot&&typeof row.commercial_snapshot==='object'&&!Array.isArray(row.commercial_snapshot)&&Object.keys(row.commercial_snapshot).length?row.commercial_snapshot:null;const snapshot=commercial||storedSubscriptionSnapshot(row);if(!snapshot)throw new Error('PayPal subscription is missing an immutable local commercial snapshot; manual reconciliation is required.');if(snapshot.providerMappingId&&String(snapshot.providerMappingId)!==String(subscription.plan_id))throw new Error('PayPal Billing Plan ID does not match the stored subscription contract.');return snapshot;}
async function activateSubscription(subscriptionId){const subscription=await getSubscription(subscriptionId),mapping=parseCustomId(subscription.custom_id);if(!mapping)throw new Error('PayPal subscription is missing internal purchase metadata');const snapshot=await immutableSubscriptionContract(subscription,mapping);
  const alreadySettled=(await query(`SELECT 1 FROM subscriptions WHERE source='paypal' AND provider_subscription_id=$1 LIMIT 1`,[subscription.id])).rowCount>0;
  // Access is never withheld from a customer PayPal reports as having an active agreement: an unconfirmed first payment is flagged
  // for operator review instead of blocking activation.
  if(!alreadySettled&&!verifiedRecurringPayment(subscription,snapshot))await require('./settlement-review').flagForReview({provider:'paypal',customerId:mapping.customerId,providerReference:subscription.id,checkoutIntentId:snapshot?.checkoutIntentId,reasons:['PayPal has not reported a first payment that covers the checkout contract.'],detail:{providerStatus:subscription.status||null}});
  const effectiveProviderStatus=await paypalActivationProviderStatus(subscription);const activated=await lifecycle.activatePurchase({customerId:mapping.customerId,planId:mapping.planId,provider:'paypal',providerSubscriptionId:subscription.id,providerStatus:effectiveProviderStatus,periodStart:subscription.start_time||new Date(),periodEnd:subscription.billing_info?.next_billing_time||null,cancelAtPeriodEnd:false,commercialSnapshot:snapshot,providerPaymentVerified:verifiedRecurringPayment(subscription,snapshot)});await checkoutIntents.completeVerifiedProvider('paypal',subscription.id,'completed');if(paypalHealthy(subscription.status)&&paypalBillingCleared(subscription))await failedRenewals.resolveOpen({provider:'paypal',providerSubscriptionId:subscription.id,note:'PayPal activation confirms no failed payments or outstanding balance.'});await resolveRecordedPlanChange(mapping,subscription.id);return activated;}
// A provider-returned last payment with a positive amount, currency and valid
// payment time is evidence of collection; ACTIVE by itself is not.
function verifiedRecurringPayment(subscription,snapshot){
  const payment=subscription?.billing_info?.last_payment;
  const amount=paypalMinor(payment?.amount);
  const paidAt=new Date(payment?.time||0).getTime();
  // The collected amount must cover the frozen first-period price. PayPal may add tax on top, so it is a floor, never a
  // reason to refuse; collecting less than the contract is never proof of payment.
  const expected=Number(snapshot?.discountedMinor??snapshot?.priceMinor);
  return Number.isInteger(amount)&&amount>0&&Number.isFinite(paidAt)&&paidAt>0&&
    Number.isInteger(expected)&&expected>0&&amount>=expected&&
    String(payment?.amount?.currency_code||'').toUpperCase()===String(snapshot?.currency||'').toUpperCase()&&
    Boolean(snapshot?.currency);
}
function firstPaymentPending(){
  const error=new Error('PayPal has not reported a successful first payment for this subscription yet. Access starts as soon as the payment is confirmed.');
  error.code='PAYPAL_FIRST_PAYMENT_PENDING';error.retryable=true;error.expose=true;return error;
}
function paypalStatus(value){return providerLifecycleState.normalizeStatus('paypal',value);}
function paypalHealthy(status){return providerLifecycleState.isHealthy('paypal',status);}
function paypalTerminal(status){return providerLifecycleState.isTerminal('paypal',status);}
function paidThroughCancellationUpdate(existing,subscription,now=new Date()){
  const providerStatus=paypalStatus(subscription?.status),nextBilling=subscription?.billing_info?.next_billing_time||null;
  const end=existing?.current_period_end?new Date(existing.current_period_end):null;
  const paidThrough=Boolean(existing&&existing.billing_mode==='subscription'&&!existing.refund_terminated_at&&end&&!Number.isNaN(end.getTime())&&end>now);
  if(!['CANCELLED','CANCELED'].includes(providerStatus)||!paidThrough)return{providerStatus:subscription?.status,periodEnd:nextBilling,cancelAtPeriodEnd:null,preserved:false};
  let effectiveProviderStatus='ACTIVE';
  if(existing.status==='trialing')effectiveProviderStatus='APPROVED';
  else if(existing.status==='paused')effectiveProviderStatus='SUSPENDED';
  else if(existing.status==='past_due')effectiveProviderStatus=null;
  return{providerStatus:effectiveProviderStatus,periodEnd:end,cancelAtPeriodEnd:true,preserved:true};
}
async function syncCurrentSubscription(subscriptionId,{activateMissing=true}={}){
  const subscription=await getSubscription(subscriptionId),providerStatus=paypalStatus(subscription.status);
  const local=await query(`SELECT status,billing_mode,current_period_end,refund_terminated_at FROM subscriptions WHERE source='paypal' AND provider_subscription_id=$1 LIMIT 1`,[subscription.id]);
  const update=paidThroughCancellationUpdate(local.rows[0]||null,subscription);
  // PayPal can remain ACTIVE while a failed renewal is being retried. Never
  // release the existing payment-delinquency hold just because the agreement
  // itself is active while provider billing_info still reports money owed.
  const existingDelinquent=local.rows[0]?.status==='past_due';
  const effectiveStatus=paypalHealthy(providerStatus)
    && (paypalOutstandingRenewal(subscription)
      || (existingDelinquent&&!paypalBillingCleared(subscription)))
    ? 'PAST_DUE' : update.providerStatus;
  const row=await lifecycle.updateProviderSubscription({provider:'paypal',providerSubscriptionId:subscription.id,providerStatus:effectiveStatus,periodEnd:update.periodEnd,cancelAtPeriodEnd:update.cancelAtPeriodEnd});
  if(row)return{row,subscription,providerStatus,preservedPaidThrough:update.preserved};
  const intent=await checkoutIntents.findProviderIntent('paypal',subscription.id);
  if(intent&&activateMissing){const activated=await activateSubscription(subscription.id);return{row:activated,subscription,providerStatus,preservedPaidThrough:false};}
  if(!intent)console.warn('PayPal subscription update has no local subscription or checkout intent:',subscription.id);
  return{row:null,subscription,providerStatus,preservedPaidThrough:false};
}
async function syncSubscription(subscriptionId){return(await syncCurrentSubscription(subscriptionId)).row;}
async function verifyWebhook(headers,event){const config=await providerSettings.get('paypal');if(!config.webhookId)throw new Error('PayPal webhook ID is not configured');const result=await api('/v1/notifications/verify-webhook-signature',{method:'POST',body:{auth_algo:headers['paypal-auth-algo'],cert_url:headers['paypal-cert-url'],transmission_id:headers['paypal-transmission-id'],transmission_sig:headers['paypal-transmission-sig'],transmission_time:headers['paypal-transmission-time'],webhook_id:config.webhookId,webhook_event:event}});return result.verification_status==='SUCCESS';}
function paypalAmount(resource){const value=resource?.amount?.total??resource?.amount?.value??resource?.seller_payable_breakdown?.total_refunded_amount?.value;const currency=resource?.amount?.currency??resource?.amount?.currency_code??resource?.seller_payable_breakdown?.total_refunded_amount?.currency_code;return{minor:value!=null&&Number.isFinite(Number(value))?Math.round(Number(value)*100):null,currency:currency||null};}
function paypalLedgerMoney(value){
  const raw=value?.value??value?.total;
  const currency=String(value?.currency_code??value?.currency??'').toUpperCase();
  if(raw==null||!currency)return{minor:null,currency:null};
  const minor=livePaypalHistory.moneyMinor({value:raw,currency_code:currency});
  return{minor,currency};
}
function paypalLiveTransactionId(resource,subscriptionId=null){
  const blocked=String(subscriptionId||'');
  for(const value of [resource?.sale_id,resource?.transaction_id,resource?.id]){
    const id=String(value||'').trim();
    if(id&&id!==blocked&&!/^I-/i.test(id))return id;
  }
  return null;
}
async function recordPaypalLivePayment(event,resource,{subscriptionId=null,customerId=null,type='paypal_sale'}={}){
  const transactionId=paypalLiveTransactionId(resource,subscriptionId);
  const amount=paypalLedgerMoney(resource?.amount||null);
  if(!transactionId||!Number.isInteger(amount.minor)||amount.minor<=0||!amount.currency)return{recorded:false};
  const owner=customerId||await financialState.resolveCustomerId({
    provider:'paypal',
    providerTransactionId:transactionId,
    providerReferences:[subscriptionId],
    email:resource?.payer?.email_address||resource?.payer_email||null
  });
  if(!owner)return{recorded:false,unmatched:true,transactionId};
  const fee=paypalLedgerMoney(resource?.transaction_fee||resource?.seller_receivable_breakdown?.paypal_fee||null);
  const feeMinor=Number.isInteger(fee.minor)&&fee.minor>=0?fee.minor:0;
  await financialState.recordTransaction({
    provider:'paypal',
    providerTransactionId:transactionId,
    transactionType:type,
    transactionStatus:'COMPLETED',
    occurredAt:resource?.create_time||resource?.update_time||event?.create_time||new Date(),
    currency:String(amount.currency).toUpperCase(),
    grossMinor:amount.minor,
    feeMinor,
    netMinor:amount.minor-feeMinor,
    providerReferenceId:subscriptionId||null,
    providerSourceId:resource?.parent_payment||null,
    customerId:owner,
    metadata:{
      providerAuthoritative:true,
      feeDataAvailable:false,
      livePaypalWebhook:true,
      providerEventId:event?.id||null,
      billingAgreementId:subscriptionId||null,
      source:'paypal_webhook'
    }
  });
  return{recorded:true,transactionId,customerId:owner};
}
function paypalSubscriptionTransactionAmounts(transaction){
  const breakdown=transaction?.amount_with_breakdown||{};
  const gross=paypalLedgerMoney(breakdown.gross_amount||transaction?.amount||null);
  if(!Number.isInteger(gross.minor)||gross.minor<=0||!gross.currency)return null;
  const feeMoney=paypalLedgerMoney(breakdown.fee_amount||null);
  const netMoney=paypalLedgerMoney(breakdown.net_amount||null);
  const sameFeeCurrency=!breakdown.fee_amount||String(feeMoney.currency||'').toUpperCase()===String(gross.currency).toUpperCase();
  const sameNetCurrency=!breakdown.net_amount||String(netMoney.currency||'').toUpperCase()===String(gross.currency).toUpperCase();
  const feeMinor=Number.isInteger(feeMoney.minor)&&sameFeeCurrency?Math.abs(feeMoney.minor):0;
  const derivedNet=gross.minor-feeMinor;
  const netMinor=Number.isInteger(netMoney.minor)&&sameNetCurrency?Math.abs(netMoney.minor):derivedNet;
  const feeDataAvailable=Boolean(
    breakdown.fee_amount&&breakdown.net_amount&&
    Number.isInteger(feeMoney.minor)&&Number.isInteger(netMoney.minor)&&
    sameFeeCurrency&&sameNetCurrency&&derivedNet===netMinor
  );
  if(feeMinor>gross.minor||netMinor<0)return null;
  return{
    grossMinor:gross.minor,
    feeMinor,
    netMinor,
    currency:String(gross.currency).toUpperCase(),
    feeDataAvailable
  };
}
function paypalSubscriptionTransactionWindow(eventAt,now=new Date()){
  const current=now instanceof Date?now:new Date(now);
  const parsed=new Date(eventAt||current);
  const center=Number.isNaN(parsed.getTime())?current:parsed;
  const spanMs=36*60*60*1000;
  const start=new Date(center.getTime()-spanMs);
  const endCandidate=new Date(center.getTime()+spanMs);
  const end=endCandidate<current?endCandidate:current;
  return{start:start.toISOString(),end:end.toISOString()};
}
async function recordPayPalSubscriptionTransactions(subscriptionId,customerId,{eventAt=null}={}){
  const id=String(subscriptionId||'').trim(),owner=String(customerId||'').trim();
  if(!/^I-/i.test(id)||!owner)return{recorded:0,seen:0};
  const window=paypalSubscriptionTransactionWindow(eventAt);
  const payload=await api(`/v1/billing/subscriptions/${encodeURIComponent(id)}/transactions?start_time=${encodeURIComponent(window.start)}&end_time=${encodeURIComponent(window.end)}`);
  let recorded=0,seen=0;
  for(const transaction of payload?.transactions||[]){
    if(String(transaction?.status||'').toUpperCase()!=='COMPLETED'||!transaction?.id)continue;
    seen+=1;
    const values=paypalSubscriptionTransactionAmounts(transaction);
    if(!values)continue;
    await financialState.recordTransaction({
      provider:'paypal',
      providerTransactionId:String(transaction.id),
      transactionType:'paypal_subscription_payment',
      transactionStatus:'COMPLETED',
      occurredAt:transaction.time||eventAt||new Date(),
      currency:values.currency,
      grossMinor:values.grossMinor,
      feeMinor:values.feeMinor,
      netMinor:values.netMinor,
      providerReferenceId:id,
      customerId:owner,
      metadata:{
        providerAuthoritative:true,
        feeDataAvailable:Boolean(values.feeDataAvailable),
        livePaypalSubscriptionLookup:true,
        referenceType:'SUB',
        source:'paypal_subscription_transactions'
      }
    });
    recorded+=1;
  }
  return{recorded,seen};
}
async function recordPaypalLiveRefund(event,resource,{customerId=null,referenceId=null,sourceId=null,reversed=false}={}){
  const transactionId=String(resource?.id||'').trim();
  if(!transactionId||transactionId===String(referenceId||''))return{recorded:false};
  const amount=paypalLedgerMoney(resource?.amount||null);
  if(!Number.isInteger(amount.minor)||amount.minor<=0||!amount.currency)return{recorded:false};
  if(!customerId)return{recorded:false,unmatched:true,transactionId};
  await financialState.recordTransaction({
    provider:'paypal',
    providerTransactionId:transactionId,
    transactionType:reversed?'paypal_reversal':'paypal_refund',
    transactionStatus:'COMPLETED',
    occurredAt:resource?.create_time||resource?.update_time||event?.create_time||new Date(),
    currency:String(amount.currency).toUpperCase(),
    grossMinor:-Math.abs(amount.minor),
    feeMinor:0,
    netMinor:-Math.abs(amount.minor),
    providerReferenceId:referenceId||null,
    providerSourceId:sourceId||null,
    customerId,
    metadata:{
      providerAuthoritative:true,
      feeDataAvailable:false,
      livePaypalWebhook:true,
      providerEventId:event?.id||null,
      reversed:Boolean(reversed),
      source:'paypal_webhook'
    }
  });
  return{recorded:true,transactionId,customerId};
}
async function paypalRefundContext(resource){
  const saleId=resource?.sale_id||resource?.supplementary_data?.related_ids?.sale_id||null;
  const sale=saleId?await api(`/v1/payments/sale/${encodeURIComponent(saleId)}`):null;
  const amount=paypalAmount(resource);
  const cumulativeMoney=resource?.total_refunded_amount||resource?.seller_payable_breakdown?.total_refunded_amount||resource?.amount||null;
  const cumulative=paypalAmount({amount:cumulativeMoney});
  const original=sale?paypalAmount(sale):{minor:null,currency:null};
  const fullRefund=Number.isInteger(original.minor)&&original.minor>0&&Number.isInteger(cumulative.minor)&&cumulative.minor>=original.minor;
  const providerId=resource?.billing_agreement_id||sale?.billing_agreement_id||saleId||resource?.id||null;
  return{saleId,providerId,amount,cumulativeMinor:cumulative.minor,originalMinor:original.minor,fullRefund,transactionOccurredAt:sale?.create_time||sale?.create_time||null};
}
function captureRefundAmounts(refundResource,capture,{reversed=false}={}){
  const amount=paypalAmount(refundResource);
  const original=paypalAmount(capture||{});
  const cumulativeMoney=capture?.seller_receivable_breakdown?.total_refunded_amount||capture?.total_refunded_amount||null;
  const cumulative=cumulativeMoney?paypalAmount({amount:cumulativeMoney}):amount;
  const fullRefund=Boolean(reversed)||(Number.isInteger(original.minor)&&original.minor>0&&Number.isInteger(cumulative.minor)&&cumulative.minor>=original.minor);
  return{amount,cumulativeMinor:cumulative.minor,originalMinor:original.minor,fullRefund};
}
async function paypalCaptureRefundContext(resource,{reversed=false}={}){
  const related=resource?.supplementary_data?.related_ids||resource?.related_ids||{};
  const captureId=related.capture_id||resource?.capture_id||(reversed?resource?.id:null);
  if(!captureId)throw new Error('PayPal capture refund/reversal is missing the related capture ID.');
  const capture=await api(`/v2/payments/captures/${encodeURIComponent(captureId)}`);
  const orderId=captureOrderId(capture)||related.order_id||null;
  const amounts=captureRefundAmounts(resource,capture,{reversed});
  let identity=await incidents.identityFromProviderSubscription('paypal',captureId);
  let mapping=null;
  if(identity.scope==='unresolved'&&orderId){
    const order=await api(`/v2/checkout/orders/${encodeURIComponent(orderId)}`);
    mapping=parseCustomId(order?.purchase_units?.[0]?.custom_id);
    if(mapping?.customerId)identity={scope:'direct',customerId:mapping.customerId};
  }
  return{captureId,orderId,capture,identity,mapping,...amounts,transactionOccurredAt:capture?.create_time||null};
}
async function recordCaptureLoss(event,resource,{reversed=false}={}){
  const ctx=await paypalCaptureRefundContext(resource,{reversed});
  const recorded=await incidents.record({provider:'paypal',eventId:event.id,caseId:resource?.id||ctx.captureId,kind:'refund',status:'recorded',identity:ctx.identity,providerSubscriptionId:ctx.captureId,amountMinor:ctx.amount.minor,currency:ctx.amount.currency||paypalAmount(ctx.capture).currency,metadata:{captureId:ctx.captureId,orderId:ctx.orderId,fullRefund:ctx.fullRefund,cumulativeRefundMinor:ctx.cumulativeMinor,originalAmountMinor:ctx.originalMinor,reversed:Boolean(reversed),transactionOccurredAt:ctx.transactionOccurredAt}});
  await recordPaypalLiveRefund(event,resource,{customerId:ctx.identity?.scope==='direct'?ctx.identity.customerId:null,referenceId:ctx.captureId,sourceId:ctx.orderId,reversed});
  await reverseReferralForDirectIdentity(ctx.identity,recorded,`paypal:${reversed?'reversal':'refund'}:${event.id}`,{amountMinor:ctx.amount.minor,fullLoss:ctx.fullRefund});
  return recorded;
}
async function recordSaleReversal(event,resource){
  const providerId=resource?.billing_agreement_id||resource?.supplementary_data?.related_ids?.subscription_id||resource?.id||null;
  if(!providerId)throw new Error('PayPal sale reversal is missing its subscription or sale identity.');
  const identity=await incidents.identityFromProviderSubscription('paypal',providerId);
  const amount=paypalAmount(resource);
  const recorded=await incidents.record({
    provider:'paypal',
    eventId:event.id,
    caseId:resource?.id||providerId,
    kind:'refund',
    status:'recorded',
    identity,
    providerSubscriptionId:providerId,
    amountMinor:amount.minor,
    currency:amount.currency,
    metadata:{
      fullRefund:true,
      reversed:true,
      saleId:resource?.id||null,
      transactionOccurredAt:resource?.create_time||null
    }
  });
  await recordPaypalLiveRefund(event,resource,{customerId:identity?.scope==='direct'?identity.customerId:null,referenceId:providerId,reversed:true});
  await reverseReferralForDirectIdentity(identity,recorded,`paypal:sale-reversal:${event.id}`,{amountMinor:amount.minor,fullLoss:true});
  return recorded;
}
function billingFailureSubscriptionId(resource){
  const candidates=[
    resource?.id,
    resource?.billing_agreement_id,
    resource?.supplementary_data?.related_ids?.subscription_id
  ].map(value=>String(value||'').trim()).filter(Boolean);
  return candidates.find(value=>/^I-/i.test(value))||null;
}
function paypalOutstandingRenewal(subscription){
  const billing=subscription?.billing_info||{};
  const count=Number(billing.failed_payments_count||0);
  const amount=paypalMinor(billing.outstanding_balance);
  return (Number.isFinite(count)&&count>0)||(Number.isFinite(amount)&&amount>0);
}
function paypalBillingCleared(subscription){
  const billing=subscription?.billing_info;
  if(!billing||typeof billing!=='object')return false;
  const count=Number(billing.failed_payments_count);
  const balance=paypalMinor(billing.outstanding_balance);
  return Number.isFinite(count)&&count===0&&balance===0;
}
async function paypalActivationProviderStatus(subscription){
  const providerStatus=paypalStatus(subscription?.status);
  if(!paypalHealthy(providerStatus))return subscription?.status;
  const subscriptionId=String(subscription?.id||'').trim();
  const openFailure=subscriptionId
    ? (await query(`
        SELECT 1
        FROM payment_incidents
        WHERE provider='paypal'
          AND provider_subscription_id=$1
          AND incident_type='failed_renewal'
          AND incident_status='open'
        LIMIT 1
      `,[subscriptionId])).rowCount>0
    : false;
  if(paypalOutstandingRenewal(subscription)||(openFailure&&!paypalBillingCleared(subscription)))return'PAST_DUE';
  return subscription?.status;
}
function paypalPaymentFailureCurrent(event,subscription){
  const billing=subscription?.billing_info||{};
  const eventAt=new Date(event?.create_time||0).getTime();
  const lastPaidAt=new Date(billing?.last_payment?.time||0).getTime();
  const lastFailedAt=new Date(billing?.last_failed_payment?.time||0).getTime();
  const failedCount=Math.max(0,Number(billing?.failed_payments_count||0));
  const outstandingMinor=paypalMinor(billing?.outstanding_balance)||0;
  const laterSuccessfulPayment=Number.isFinite(eventAt)&&eventAt>0
    && Number.isFinite(lastPaidAt)&&lastPaidAt>eventAt
    && (!Number.isFinite(lastFailedAt)||lastFailedAt<=lastPaidAt)
    && failedCount===0
    && outstandingMinor===0
    && paypalBillingCleared(subscription);
  return !laterSuccessfulPayment;
}
async function recordSubscriptionPaymentSuccess(event,resource){
  const subscriptionId=billingFailureSubscriptionId(resource);
  if(!subscriptionId)throw new Error('PayPal subscription payment success is missing the billing subscription ID.');
  const synced=await syncCurrentSubscription(subscriptionId,{activateMissing:false});
  const liveRecord=await recordPaypalLivePayment(event,resource,{subscriptionId,customerId:synced.row?.customer_id||null,type:'paypal_subscription_payment'});
  if(!liveRecord.recorded&&synced.row?.customer_id){
    await recordPayPalSubscriptionTransactions(subscriptionId,synced.row.customer_id,{eventAt:event?.create_time||null});
  }
  if(synced.row&&paypalHealthy(synced.providerStatus)&&paypalBillingCleared(synced.subscription)){
    await failedRenewals.resolveOpen({
      provider:'paypal',
      providerSubscriptionId:subscriptionId,
      note:'PayPal confirms the subscription is active with no failed payments or outstanding balance.'
    });
  }else if(paypalTerminal(synced.providerStatus)){
    await failedRenewals.resolveOpen({
      provider:'paypal',
      providerSubscriptionId:subscriptionId,
      note:'PayPal subscription is already terminal; delayed payment-success event cannot restore it.'
    });
  }
  return synced;
}
async function recordSubscriptionPaymentFailure(event,resource){
  const subscriptionId=billingFailureSubscriptionId(resource);
  if(!subscriptionId)throw new Error('PayPal subscription payment failure is missing the billing subscription ID.');

  // Read provider truth first without applying an ACTIVE state locally. A
  // PAYMENT.FAILED event can arrive while PayPal still reports the agreement
  // ACTIVE, and running the generic sync first could briefly release an
  // existing delinquency hold/provision access before this handler re-applies
  // past_due.
  const subscription=await getSubscription(subscriptionId),providerStatus=paypalStatus(subscription.status);

  if(paypalTerminal(providerStatus)){
    const synced=await syncCurrentSubscription(subscriptionId,{activateMissing:false});
    await failedRenewals.resolveOpen({provider:'paypal',providerSubscriptionId:subscriptionId,note:'PayPal subscription is terminal; delayed failed-renewal event is no longer actionable.'});
    return synced;
  }
  if(!paypalPaymentFailureCurrent(event,subscription)){
    const synced=await syncCurrentSubscription(subscriptionId,{activateMissing:false});
    await failedRenewals.resolveOpen({provider:'paypal',providerSubscriptionId:subscriptionId,note:'PayPal has a successful payment newer than this delayed failure event; the renewal failure is historical.'});
    return synced;
  }

  const billing=subscription?.billing_info||resource?.billing_info||{};
  const outstanding=billing.outstanding_balance||billing.last_failed_payment?.amount||resource?.amount||null,amount=paypalAmount({amount:outstanding});
  const delinquentRow=await lifecycle.updateProviderSubscription({
    provider:'paypal',
    providerSubscriptionId:subscriptionId,
    providerStatus:'PAST_DUE'
  });
  await failedRenewals.record({
    provider:'paypal',
    eventId:event.id,
    caseId:resource?.id||subscriptionId,
    providerSubscriptionId:subscriptionId,
    amountMinor:amount.minor,
    currency:amount.currency,
    metadata:{
      currentProviderStatus:providerStatus||null,
      eventType:event.event_type,
      failedPaymentsCount:Number(billing.failed_payments_count||0),
      outstandingBalanceMinor:paypalMinor(billing.outstanding_balance)
    }
  });
  return{row:delinquentRow,subscription,providerStatus,preservedPaidThrough:false};
}
async function settleTerminalCapture(resource,state='failed'){
  const orderId=captureOrderId(resource);
  if(!orderId)return null;
  return checkoutIntents.completeVerifiedProvider('paypal',orderId,state);
}
async function settleReversedApproval(resource){
  const orderId=resource?.id||resource?.order_id||resource?.supplementary_data?.related_ids?.order_id||null;
  if(!orderId)return null;
  return checkoutIntents.completeVerifiedProvider('paypal',orderId,'cancelled');
}
async function disputeIdentity(resource){const disputed=resource?.disputed_transactions?.[0]||{},tx=disputed.transaction_info||disputed,recurringId=resource?.billing_agreement_id||resource?.supplementary_data?.related_ids?.subscription_id||tx?.billing_agreement_id||null,transactionId=tx?.seller_transaction_id||null,providerId=recurringId||transactionId;let identity=await incidents.identityFromProviderSubscription('paypal',providerId);if(identity.scope==='unresolved'){const mapping=parseCustomId(tx?.custom);if(mapping?.customerId)identity={scope:'direct',customerId:mapping.customerId};}return{identity,providerId,transactionId};}
async function reverseReferralForDirectIdentity(identity,incidentResult,reason,options={}){if(identity?.scope!=='direct'||!identity.customerId||incidentResult?.extensionPaymentLoss)return null;return referrals.revisitRewardAfterAdversePayment({referredCustomerId:identity.customerId,incidentId:incidentResult?.incident?.id||null,reason,...options});}
async function handleWebhookEvent(event){const eventId=event.id,eventType=event.event_type,resource=event.resource||{};switch(eventType){case 'CHECKOUT.ORDER.APPROVED':
  // A checkout the customer cancelled or replaced is never collected, so its late approval needs no retry.
  if(resource.id)await captureOrder(resource.id).catch(error=>{if(error?.code!=='PAYPAL_CAPTURE_REFUSED'||error.intentState!=='cancelled')throw error;});
  break;case 'CHECKOUT.ORDER.DECLINED':if(resource.id)await checkoutIntents.completeVerifiedProvider('paypal',resource.id,'failed');break;case 'PAYMENT.CAPTURE.PENDING':break;case 'PAYMENT.CAPTURE.COMPLETED':{const orderId=captureOrderId(resource);if(orderId)await captureOrder(orderId);break;}case 'PAYMENT.CAPTURE.REFUNDED':await recordCaptureLoss(event,resource);break;case 'PAYMENT.CAPTURE.REVERSED':await recordCaptureLoss(event,resource,{reversed:true});break;case 'PAYMENT.CAPTURE.DENIED':await settleTerminalCapture(resource,'failed');break;case 'CHECKOUT.PAYMENT-APPROVAL.REVERSED':await settleReversedApproval(resource);break;case 'BILLING.SUBSCRIPTION.ACTIVATED':try{await activateSubscription(resource.id);}catch(error){if(error?.code!=='PAYPAL_FIRST_PAYMENT_PENDING')throw error;}break;case 'BILLING.SUBSCRIPTION.UPDATED':await syncSubscription(resource.id);break;case 'BILLING.SUBSCRIPTION.CANCELLED':case 'BILLING.SUBSCRIPTION.SUSPENDED':case 'BILLING.SUBSCRIPTION.EXPIRED':if(resource.id)await syncCurrentSubscription(resource.id,{activateMissing:false});break;case 'PAYMENT.SALE.COMPLETED':{const subscriptionId=resource.billing_agreement_id;if(subscriptionId){const synced=await syncCurrentSubscription(subscriptionId);await recordPaypalLivePayment(event,resource,{subscriptionId,customerId:synced.row?.customer_id||null,type:'paypal_sale'});if(paypalHealthy(synced.providerStatus)&&paypalBillingCleared(synced.subscription))await failedRenewals.resolveOpen({provider:'paypal',providerSubscriptionId:subscriptionId,note:'PayPal subscription recovered and its outstanding renewal balance is cleared.'});}break;}case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED':await recordSubscriptionPaymentFailure(event,resource);break;case 'BILLING.SUBSCRIPTION.PAYMENT.SUCCEEDED':await recordSubscriptionPaymentSuccess(event,resource);break;case 'PAYMENT.SALE.REVERSED':await recordSaleReversal(event,resource);break;case 'PAYMENT.SALE.DENIED':if(resource.billing_agreement_id)await recordSubscriptionPaymentFailure(event,resource);break;case 'PAYMENT.SALE.REFUNDED':{const ctx=await paypalRefundContext(resource),identity=await incidents.identityFromProviderSubscription('paypal',ctx.providerId),recorded=await incidents.record({provider:'paypal',eventId,caseId:ctx.saleId||resource.id,kind:'refund',status:'recorded',identity,providerSubscriptionId:ctx.providerId,amountMinor:ctx.amount.minor,currency:ctx.amount.currency,metadata:{saleId:ctx.saleId||resource.id,fullRefund:ctx.fullRefund,cumulativeRefundMinor:ctx.cumulativeMinor,originalAmountMinor:ctx.originalMinor,transactionOccurredAt:ctx.transactionOccurredAt}});await recordPaypalLiveRefund(event,resource,{customerId:identity?.scope==='direct'?identity.customerId:null,referenceId:ctx.saleId||ctx.providerId,sourceId:ctx.providerId});await reverseReferralForDirectIdentity(identity,recorded,`paypal:refund:${eventId}`,{amountMinor:ctx.amount.minor,fullLoss:ctx.fullRefund});break;}case 'CUSTOMER.DISPUTE.CREATED':{const ctx=await disputeIdentity(resource),amount=paypalAmount(resource);await incidents.record({provider:'paypal',eventId,caseId:resource.dispute_id||resource.id,kind:'dispute',status:'open',identity:ctx.identity,providerSubscriptionId:ctx.providerId,amountMinor:amount.minor,currency:amount.currency,metadata:{reason:resource.reason||null,transactionId:ctx.transactionId}});break;}case 'CUSTOMER.DISPUTE.RESOLVED':{const ctx=await disputeIdentity(resource),amount=paypalAmount(resource),outcome=String(resource?.dispute_outcome?.outcome_code||'').toUpperCase(),won=reconciliation.paypalMerchantWon(outcome),recorded=await incidents.record({provider:'paypal',eventId,caseId:resource.dispute_id||resource.id,kind:won?'dispute':'chargeback',status:won?'won':'lost',identity:ctx.identity,providerSubscriptionId:ctx.providerId,amountMinor:amount.minor,currency:amount.currency,metadata:{outcome,transactionId:ctx.transactionId}});if(!won)await reverseReferralForDirectIdentity(ctx.identity,recorded,`paypal:chargeback:${eventId}`,{amountMinor:amount.minor,fullLoss:true});break;}default:break;}}
async function processClaimedEvent(eventRow,event){try{await handleWebhookEvent(event);await lifecycle.finishPaymentEvent(eventRow);return{processed:true};}catch(error){await lifecycle.finishPaymentEvent(eventRow,error);console.error('PayPal webhook processing deferred to internal retry:',String(error?.message||error).replace(/[\r\n\t]+/g,' ').slice(0,300));return{processed:false,error};}}
async function processWebhook(rawBody,headers){let event;try{event=JSON.parse(Buffer.isBuffer(rawBody)?rawBody.toString('utf8'):String(rawBody));}catch{throw new Error('Invalid PayPal webhook JSON.');}if(!(await verifyWebhook(headers,event)))throw new Error('Invalid PayPal webhook signature');const eventId=event.id,eventType=event.event_type,eventRow=await lifecycle.beginPaymentEvent({provider:'paypal',eventId,eventType,payload:event});if(!eventRow)return{duplicate:true};const outcome=await processClaimedEvent(eventRow,event);return{duplicate:false,type:eventType,processingError:outcome.processed?null:String(outcome.error?.message||outcome.error||'processing failed')};}
async function retryPaymentEvent(eventRow){if(!eventRow||eventRow.provider!=='paypal')throw new Error('PayPal retry received the wrong payment event.');const event=eventRow.payload;if(!event||String(event.id||'')!==String(eventRow.provider_event_id||''))throw new Error('Stored PayPal payment event payload does not match its event ID.');return processClaimedEvent(eventRow,event);}
module.exports={enabled,operational,verifiedRecurringPayment,firstPaymentPending,createCheckout,resumeCheckout,abandonCheckout,captureOrder,captureDeclined,getOrder,activateCompletedOrder,captureOrderId,activateSubscription,syncSubscription,syncCurrentSubscription,paypalStatus,paypalHealthy,paypalTerminal,paidThroughCancellationUpdate,immutableSubscriptionContract,storedSubscriptionSnapshot,processWebhook,retryPaymentEvent,handleWebhookEvent,parseCustomId,paypalAmount,paypalRefundContext,paypalMinor,disputeIdentity,reverseReferralForDirectIdentity,captureRefundAmounts,paypalCaptureRefundContext,recordCaptureLoss,recordSaleReversal,billingFailureSubscriptionId,paypalOutstandingRenewal,paypalBillingCleared,paypalActivationProviderStatus,paypalPaymentFailureCurrent,recordSubscriptionPaymentFailure,recordSubscriptionPaymentSuccess,settleTerminalCapture,settleReversedApproval,getCapture,recordCompletedCapture,paypalLedgerMoney,paypalLiveTransactionId,recordPaypalLivePayment,paypalSubscriptionTransactionAmounts,paypalSubscriptionTransactionWindow,recordPayPalSubscriptionTransactions,recordPaypalLiveRefund};