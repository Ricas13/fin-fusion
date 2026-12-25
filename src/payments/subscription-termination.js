'use strict';

const { soft } = require('../platform/soft-failure');
const {query,transaction}=require('../db');
const providerOps=require('./provider-operations');
const billingControl=require('./billing-control');
const permanentAccess=require('../entitlements/permanent-access');
const subscriptionState=require('../entitlements/subscription-state');
const carriedTime=require('./carried-time');
const queuedPurchases=require('./queued-purchases');

const OPERATION_TYPE='subscription_terminate';
const JELLYFIN_SERVICES=new Set(['jellyfin','bundle']);

function serviceType(row){return String(row?.effective_service_type||row?.service_type_snapshot||row?.service_type||'jellyfin').trim().toLowerCase();}
function assertJellyfinPrimary(row){
    if(!row)throw new Error('Subscription not found.');
    if(row.is_addon===true)throw new Error('Add-on subscriptions cannot be ended through the current Jellyfin plan action.');
    if(!JELLYFIN_SERVICES.has(serviceType(row)))throw new Error('This subscription does not provide current Jellyfin access.');
    return row;
}
function reasonText(value){return String(value||'Current Jellyfin plan ended by administrator').trim().slice(0,500)||'Current Jellyfin plan ended by administrator';}
function manual(message){const error=new Error(message);error.providerOperationManual=true;return error;}

async function subscriptionRow(subscriptionId,{client=null}={}){
    const db=client||{query};
    const result=await db.query(`
        SELECT s.*,p.is_addon,p.service_type,
               COALESCE(NULLIF(s.service_type_snapshot,''),p.service_type,'jellyfin') AS effective_service_type
        FROM subscriptions s
        JOIN plans p ON p.id=s.plan_id
        WHERE s.id=$1
        LIMIT 1
    `,[subscriptionId]);
    return result.rows[0]||null;
}

async function currentJellyfinSubscription(customerId){
    const row=await subscriptionState.effectiveSubscription(customerId,{includeBlocked:true});
    if(!row||row.is_addon===true||!JELLYFIN_SERVICES.has(serviceType(row)))return null;
    return row;
}

async function cleanupCreationIntentsAfterEntitlementChange(customerId){
    try{
        const result=await require('../automation/jellyfin-creation-intent-recovery').recoverCustomer(customerId);
        if(Number(result?.failed||0)>0)console.warn('Immediate media creation-intent cleanup incomplete after entitlement change.',{
            customerId,
            failed:Number(result.failed||0),
            warning:result.warning||null
        });
        return result;
    }catch(error){
        // Billing/provider termination is authoritative and must never be rolled
        // back because remote media cleanup is temporarily unavailable. The
        // normal stale-intent worker remains the durable retry owner.
        console.warn('Immediate media creation-intent cleanup deferred after entitlement change.',{
            customerId,
            error:String(error?.message||error).slice(0,800)
        });
        return{failed:1,deferred:true,error:String(error?.message||error).slice(0,800)};
    }
}

async function releaseCancelledPlanChangeLeases(customerId, serverIds = []) {
    const unique = [...new Set((serverIds || []).map(value => String(value || '').trim()).filter(Boolean))];
    if (!unique.length) return { released: 0, failed: 0 };
    const planChange = require('./customer-plan-change');
    let released = 0, failed = 0;
    for (const serverId of unique) {
        try {
            await planChange.releaseScheduledMediaPlacement(customerId, serverId);
            released += 1;
        } catch (error) {
            failed += 1;
            console.warn('Cancelled plan-change placement lease release deferred.', {
                customerId, serverId, error: String(error?.message || error).slice(0, 500)
            });
        }
    }
    return { released, failed };
}

async function terminateLocal(subscriptionId,customerId,{actorUserId=null,reason='',providerBillingChanged=false,reference=null}={}){
    const note=reasonText(reason),auditReference=reference?String(reference).slice(0,200):null;
    const result=await transaction(async client=>{
        await queuedPurchases.lockQueueOwner(client,customerId);
        const row=await client.query(`
            SELECT s.*,p.is_addon,p.is_free_tier,p.service_type,
                   COALESCE(NULLIF(s.service_type_snapshot,''),p.service_type,'jellyfin') AS effective_service_type
            FROM subscriptions s
            JOIN plans p ON p.id=s.plan_id
            WHERE s.id=$1 AND s.customer_id=$2
            FOR UPDATE OF s
        `,[subscriptionId,customerId]);
        const subscription=assertJellyfinPrimary(row.rows[0]||null);
        // Capture the actual paid anchor before terminating it. Free/manual
        // access and already-ended rows must not advance unrelated purchases.
        const paidAnchor=(await client.query(
            'SELECT 1 FROM public.prepaid_paid_time($1) WHERE subscription_id=$2',
            [customerId,subscription.id])).rowCount>0;
        const queueBefore=paidAnchor?await queuedPurchases.accessEndBefore(client,subscription.id):null;
        const permanent=await permanentAccess.revokeInTransaction(client,customerId,{actorUserId,reason:`Jellyfin plan ended: ${note}`.slice(0,500),expectedSubscriptionId:subscription.id});
        const permanentOnOtherSubscription=Boolean(permanent.subscriptionMismatch);
        let permanentOnOtherPrimary=false;
        if(permanentOnOtherSubscription){
            const pinned=await client.query(`
                SELECT COALESCE(p.is_free_tier,FALSE) AS is_free_tier
                FROM subscriptions s
                JOIN plans p ON p.id=s.plan_id
                WHERE s.id=$1 AND s.customer_id=$2
                LIMIT 1
            `,[permanent.subscriptionId,customerId]);
            permanentOnOtherPrimary=Boolean(pinned.rowCount&&!pinned.rows[0].is_free_tier);
        }
        // Free and primary Jellyfin access are independent lanes. Ending an
        // exact Free subscription may preserve Permanent Access only when that
        // override is proven to belong to the independent paid/primary lane.
        // A same-lane/stale Free mismatch still fails closed so automation
        // cannot silently defeat an administrator's Free-access override.
        if(permanentOnOtherSubscription&&(!subscription.is_free_tier||!permanentOnOtherPrimary))throw new Error('Permanent access is pinned to a different subscription. Reconcile the customer before ending this plan.');
        const ended=await client.query(`
            UPDATE subscriptions
            SET status='cancelled',current_period_end=LEAST(COALESCE(current_period_end,NOW()),NOW()),service_extension_days=0,cancel_at_period_end=TRUE,updated_at=NOW()
            WHERE id=$1 AND customer_id=$2
            RETURNING id,status,current_period_end,cancel_at_period_end,service_extension_days
        `,[subscription.id,customerId]);
        if(!ended.rowCount)throw new Error('Subscription changed before it could be ended.');
        await queuedPurchases.moveQueuedPurchases(client,subscription.id,queueBefore);
        const cancelledChanges=await client.query(`
            UPDATE customer_plan_changes
            SET state='cancelled',error=COALESCE(error,'Underlying subscription was terminated.'),updated_at=NOW()
            WHERE current_subscription_id=$1 AND state IN('pending','awaiting_checkout')
            RETURNING target_media_server_id
        `,[subscription.id]);
        await client.query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'billing.subscription.terminate_local','subscription',$2,$3::jsonb)`,[actorUserId,subscription.id,JSON.stringify({customerId,reason:note,reference:auditReference,serviceType:serviceType(subscription),provider:subscription.source||null,providerBillingChanged:Boolean(providerBillingChanged),permanentAccessRevoked:Boolean(permanent.changed),permanentAccessPreservedOnOtherSubscription:permanentOnOtherPrimary})]);
        return{...ended.rows[0],customerId,serviceType:serviceType(subscription),provider:subscription.source||null,permanentAccessRevoked:Boolean(permanent.changed),permanentAccessPreservedOnOtherSubscription:permanentOnOtherPrimary,providerBillingChanged:Boolean(providerBillingChanged),reference:auditReference,cancelledPlanChangeServerIds:cancelledChanges.rows.map(row=>row.target_media_server_id).filter(Boolean)};
    });
    result.planChangeLeaseCleanup=await releaseCancelledPlanChangeLeases(customerId,result.cancelledPlanChangeServerIds);
    result.creationIntentCleanup=await cleanupCreationIntentsAfterEntitlementChange(customerId);
    return result;
}

async function continueRecurringOperation(op,row,{adapter=null,actorUserId=null,reason='',recovered=false}={}){
    assertJellyfinPrimary(row);
    if(String(row.customer_id)!==String(op.owner_id))throw manual('Termination subscription no longer belongs to this provider operation owner.');
    if(!billingControl.isRecurring(row))throw manual('Termination recovery no longer points to a recurring Stripe/PayPal subscription.');
    if(op.state==='reconciled')return{ok:true,reused:true,providerOperationId:op.id,subscriptionId:row.id};
    const note=reasonText(reason||op.request_snapshot?.reason);
    const remote=await billingControl.terminateRecurringForDeletion(row,{adapter,idempotencyKey:op.idempotency_key});
    await providerOps.observed(op.id,{result:{terminationStatus:remote.status,remoteStatus:remote.remoteStatus||null,recovered:Boolean(recovered)}});
    if(!['provider_applied','local_applied'].includes(op.state))await providerOps.providerApplied(op.id,{providerReference:row.provider_subscription_id,result:{terminationStatus:remote.status,remoteStatus:remote.remoteStatus||null,recovered:Boolean(recovered)}});
    let local=null;
    if(op.state!=='local_applied'){
        local=await terminateLocal(row.id,row.customer_id,{actorUserId,reason:note,providerBillingChanged:true,reference:op.idempotency_key});
        await providerOps.localApplied(op.id,{localReference:row.id,result:{subscriptionStatus:local.status,currentPeriodEnd:local.current_period_end,permanentAccessRevoked:local.permanentAccessRevoked,recovered:Boolean(recovered)}});
    }
    await providerOps.reconciled(op.id,{result:{subscriptionId:row.id,customerId:row.customer_id,terminated:true,recovered:Boolean(recovered)}});
    return{ok:true,providerOperationId:op.id,subscriptionId:row.id,provider:row.source,remote,local,recovered:Boolean(recovered)};
}

async function terminateRecurringNow(row,{actorUserId=null,reason='',idempotencyKey=null,adapter=null}={}){
    const subscriptionId=row?.subscription_id||row?.id;
    const current=assertJellyfinPrimary(await subscriptionRow(subscriptionId));
    if(!billingControl.isRecurring(current))throw new Error('This is not a recurring Stripe/PayPal subscription.');
    const note=reasonText(reason);
    const op=await providerOps.begin({
        provider:current.source,
        scope:'customer',
        ownerId:current.customer_id,
        operationType:OPERATION_TYPE,
        localReference:current.id,
        idempotencyKey:idempotencyKey||`subscription-terminate:${current.id}`,
        request:{subscriptionId:current.id,providerSubscriptionId:current.provider_subscription_id,serviceType:serviceType(current),reason:note}
    });
    try{return await continueRecurringOperation(op,current,{adapter,actorUserId,reason:note,recovered:false});}
    catch(error){await providerOps.recordError(op.id,error).catch(soft('payments/subscription-termination providerOps.recordError'));throw error;}
}

async function recoverProviderOperation(op,{adapter=null}={}){
    if(op.operation_type!==OPERATION_TYPE)throw manual(`Unsupported subscription termination recovery type ${op.operation_type}.`);
    const request=op.request_snapshot||{},subscriptionId=request.subscriptionId||op.local_reference;
    if(!subscriptionId)throw manual('Termination recovery snapshot is missing its subscription reference.');
    const row=await subscriptionRow(subscriptionId);
    if(!row)throw manual('Termination subscription no longer exists locally.');
    const result=await continueRecurringOperation(op,row,{adapter,reason:request.reason,recovered:true});
    try{await require('../jellyfin/resilient-provisioning').reconcileCustomer(row.customer_id);}catch(error){console.warn('Recovered subscription termination access reconciliation deferred:',error.message);}
    return{...result,id:op.id,type:op.operation_type};
}

async function hardRevokeRefundedStremio(customerId,result){
    if(!result||!['stremio','bundle'].includes(String(result.serviceType||'')))return result;
    const stremio=require('../stremio/entitlements');
    const remaining=await stremio.entitledSubscription(customerId);
    if(remaining)return{...result,stremioRevoked:false,stremioPreservedBySubscription:true};
    await stremio.revoke(customerId);
    const managed=require('../stremio/managed-entitlements');
    // Refund teardown must be isolated to this customer. A stale mapping owned
    // by somebody else must never block the affected customer's Jellyfin/Emby/
    // Discord reconciliation or make this payment event retry forever.
    const managedCleanup=await managed.revokeCustomerInactiveMappings(customerId);
    if(Number(managedCleanup?.failed||0)>0){
        const error=new Error(managedCleanup.warning||'Some managed Stremio access could not be revoked after the refund.');
        error.code='STREMIO_REFUND_CLEANUP_INCOMPLETE';
        throw error;
    }
    return{...result,changed:true,stremioRevoked:true,managedStremioRevoked:Number(managedCleanup?.revoked||0)};
}

// Service-agnostic version of terminateLocal for confirmed-refund handling:
// "a confirmed refund removes the associated plan" applies to any service
// (Jellyfin, Stremio, bundle, add-on). A subscription-pinned Permanent Access
// override is also part of that subscription's effective entitlement, so it
// must be revoked in the same transaction when (and only when) it is pinned to
// this exact refunded subscription. Independent service admin authority remains
// untouched: an explicit admin_present directive still wins over automation.
//
// Stremio is deliberately stricter after a confirmed refund than an ordinary
// expiry. An expiry may keep the old installation credential around so the
// addon can show the friendly "subscription ended" state. A refund is an
// explicit removal: once no other Stremio/bundle entitlement remains, the
// install credential and managed media-server identities are revoked too.
async function terminateForRefund(subscriptionId,customerId,{actorUserId=null,reason='',reference=null}={}){
    const note=reasonText(reason),auditReference=reference?String(reference).slice(0,200):null;
    let carryIssue=null,refundedRow=null;
    const local=await transaction(async client=>{
        // One lock order everywhere: the customer, then the subscription. This
        // path may bring replaced rows back or take carried time off another row.
        await client.query('SELECT id FROM customers WHERE id=$1 FOR UPDATE',[customerId]);
        const row=await client.query(`
            SELECT s.*,p.service_type
            FROM subscriptions s JOIN plans p ON p.id=s.plan_id
            WHERE s.id=$1 AND s.customer_id=$2 AND s.superseded_by IS NULL
            FOR UPDATE OF s
        `,[subscriptionId,customerId]);
        if(!row.rowCount){
            if(await carriedTime.reverseSource(client,subscriptionId,customerId))return{changed:true,reason:'carried_time_reversed',id:subscriptionId,customerId,permanentAccessRevoked:false};
            return{changed:false,reason:'not_found_or_superseded'};
        }
        const subscription=row.rows[0],effectiveServiceType=serviceType(subscription);
        const permanent=await permanentAccess.revokeInTransaction(client,customerId,{
            actorUserId,
            reason:`Confirmed payment loss: ${note}`.slice(0,500),
            expectedSubscriptionId:subscription.id
        });
        const permanentAccessRevoked=Boolean(permanent.changed);
        // Time carried onto this plan from other payments goes back to them, or
        // is recorded as owed. Checked even when the row has already ended.
        refundedRow=subscription;
        carryIssue=carriedTime.owedProblem(await carriedTime.returnToSources(client,subscription.id));
        // A mismatch means an administrator has since pinned Permanent Access
        // to another subscription. Refund automation must not defeat that newer
        // explicit authority.
        if(subscription.refund_terminated_at){
            const recovered=(await client.query('SELECT public.recover_independent_paid_extensions($1) AS id',[subscription.id])).rows[0]?.id||null;
            return{changed:permanentAccessRevoked||Boolean(recovered),reason:'already_terminated',id:subscription.id,customerId,serviceType:effectiveServiceType,permanentAccessRevoked,recoveredExtensionSubscriptionId:recovered};
        }
        const before=(await client.query(
            "SELECT current_period_end::text AS base_end,(current_period_end+make_interval(days=>service_extension_days))::text AS access_end FROM subscriptions WHERE id=$1",
            [subscription.id])).rows[0];
        const ended=await client.query(`
            UPDATE subscriptions
            SET status='cancelled',current_period_end=LEAST(COALESCE(current_period_end,NOW()),NOW()),service_extension_days=0,cancel_at_period_end=TRUE,updated_at=NOW()
            WHERE id=$1 AND customer_id=$2
            RETURNING id,status,current_period_end,cancel_at_period_end,service_extension_days
        `,[subscription.id,customerId]);
        const cancelledChanges=await client.query(`
            UPDATE customer_plan_changes
            SET state='cancelled',error=COALESCE(error,'Underlying subscription was terminated by refund/reversal.'),updated_at=NOW()
            WHERE current_subscription_id=$1 AND state IN('pending','awaiting_checkout')
            RETURNING target_media_server_id
        `,[subscription.id]);
        await client.query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'billing.subscription.terminate_for_refund','subscription',$2,$3::jsonb)`,
            [actorUserId,subscription.id,JSON.stringify({customerId,reason:note,reference:auditReference,serviceType:effectiveServiceType,permanentAccessRevoked,permanentAccessSubscriptionMismatch:Boolean(permanent.subscriptionMismatch)})]);
        const recovered=(await client.query('SELECT public.recover_independent_paid_extensions($1) AS id',[subscription.id])).rows[0]?.id||null;
        // Compact later paid purchases after the independent extension (if any),
        // not after the refunded base period. The customer lock serializes this
        // with new checkout settlements. A replay follows the terminal branch.
        if(before&&['stripe','paypal','plisio'].includes(subscription.source)){
            await client.query(`SELECT public.pull_prepaid_queue($1,$2,$3::timestamptz,
                GREATEST(0,EXTRACT(EPOCH FROM ($4::timestamptz-GREATEST(NOW(),COALESCE(
                    (SELECT current_period_end+make_interval(days=>service_extension_days) FROM subscriptions WHERE id=$5),NOW()))))),
                $6,(SELECT current_period_end+make_interval(days=>service_extension_days) FROM subscriptions WHERE id=$5))`,
                [customerId,effectiveServiceType,before.base_end,before.access_end,recovered,subscription.id]);
        }
        return{changed:true,...ended.rows[0],customerId,serviceType:effectiveServiceType,permanentAccessRevoked,recoveredExtensionSubscriptionId:recovered,cancelledPlanChangeServerIds:cancelledChanges.rows.map(row=>row.target_media_server_id).filter(Boolean)};
    });
    await carriedTime.reportProblem(customerId,refundedRow,carryIssue);
    const result=await hardRevokeRefundedStremio(customerId,local);
    result.planChangeLeaseCleanup=await releaseCancelledPlanChangeLeases(customerId,result.cancelledPlanChangeServerIds);
    result.creationIntentCleanup=await cleanupCreationIntentsAfterEntitlementChange(customerId);
    return result;
}

module.exports={OPERATION_TYPE,JELLYFIN_SERVICES,serviceType,assertJellyfinPrimary,subscriptionRow,currentJellyfinSubscription,cleanupCreationIntentsAfterEntitlementChange,releaseCancelledPlanChangeLeases,terminateLocal,terminateForRefund,hardRevokeRefundedStremio,terminateRecurringNow,recoverProviderOperation};
