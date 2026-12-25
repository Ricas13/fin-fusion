'use strict';

const { soft } = require('./soft-failure');
const crypto=require('crypto');
const {query}=require('../db');
const requestUsers=require('../integrations/request-user-sync');
const accessCards=require('./customer-360-access-cards');
const serviceDesiredState=require('../entitlements/service-desired-state');
const customerInactivityStatus=require('../automation/customer-inactivity-status');
const financialState=require('../payments/provider-financial-state');
const moneyFormat=require('./money-format');
const {esc,csrfHidden}=require('./html-primitives');
const timeline=require('./customer-360-timeline');

function dt(value){if(!value)return'—';const d=new Date(value);return Number.isNaN(d.getTime())?'—':d.toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'});}
function money(minor,currency='GBP'){return moneyFormat.formatMinor(minor,currency);}
function pill(text,tone=''){return `<span class="pill ${tone}">${esc(text)}</span>`;}
function buttonForm(token,action,label,{tone='secondary',fields={}}={}){return `<form class="plainForm" method="post" action="${esc(action)}" data-native-submit="true">${csrfHidden(token)}${Object.entries(fields).map(([name,value])=>`<input type="hidden" name="${esc(name)}" value="${esc(value)}">`).join('')}<button class="button ${esc(tone)} sm" type="submit">${esc(label)}</button></form>`;}
function actionLink(customerId,action,label,{tone='secondary',params={}}={}){const queryString=new URLSearchParams(Object.entries(params).filter(([,value])=>value!==undefined&&value!==null&&String(value)!=='').map(([key,value])=>[key,String(value)])).toString();const href=`/admin/users/${encodeURIComponent(customerId)}/actions/${encodeURIComponent(action)}${queryString?`?${queryString}`:''}`;return `<a class="button ${esc(tone)} sm" href="${esc(href)}">${esc(label)}</a>`;}
function customerLink(customerId,path,label,{tone='secondary',params={}}={}){const queryString=new URLSearchParams(Object.entries(params).filter(([,value])=>value!==undefined&&value!==null&&String(value)!=='').map(([key,value])=>[key,String(value)])).toString();const href=`/admin/users/${encodeURIComponent(customerId)}/${path}${queryString?`?${queryString}`:''}`;return `<a class="button ${esc(tone)} sm" href="${esc(href)}">${esc(label)}</a>`;}
function stateRow(label,value){return `<div class="opState"><span>${esc(label)}</span><strong>${value}</strong></div>`;}
function card(title,status,body,actions='',extraClass='',id=''){return `<section${id?` id="${esc(id)}"`:''} class="opCard ${esc(extraClass)}"><div class="opCardHead"><h2>${esc(title)}</h2>${status||''}</div><div class="opCardBody">${body}</div>${actions?`<div class="opActions">${actions}</div>`:''}</section>`;}
// Every collapsible section on the customer page uses this one component: title, a one-line
// summary of what is inside (so you rarely need to open it), and a chevron on the right.
function disclosure(title,summary,body,{id='',open=false,tone=''}={}){return `<details class="opDisclosure opFold${tone?` opFold--${esc(tone)}`:''}"${id?` id="${esc(id)}"`:''}${open?' open':''}><summary><span class="opFoldTitle">${esc(title)}</span><small>${esc(summary||'')}</small><span class="opChevron" aria-hidden="true"></span></summary><div class="opDisclosureBody">${body}</div></details>`;}
function currentSubscriptions(detail){return (detail.subscriptions||[]).filter(s=>['active','trialing','past_due','paused'].includes(String(s.status||''))&&(!s.current_period_end||new Date(s.current_period_end)>new Date()));}
function recurring(sub){const ref=String(sub?.provider_subscription_id||'');return (sub?.source==='stripe'&&/^sub_/i.test(ref))||(sub?.source==='paypal'&&/^I-/i.test(ref));}
function jellyfinPlan(sub){return ['jellyfin','bundle'].includes(String(sub?.service_type_snapshot||sub?.service_type||'jellyfin').toLowerCase());}

// An absolute activation link carries a live token, so in production it is only built on an https public base URL (same rule as
// operations-settings.absoluteUrl). Otherwise only the relative /activate/... path is shown.
function secureActivationBase(base,env=process.env){
  const raw=String(base||'').trim();
  if(!raw)return'';
  let parsed;
  try{parsed=new URL(raw);}catch{return'';}
  if(!['http:','https:'].includes(parsed.protocol))return'';
  if(String(env.NODE_ENV||'').toLowerCase()==='production'&&parsed.protocol!=='https:')return'';
  return raw;
}

// The current one-time onboarding link (recoverable: the token is stored encrypted), so the operator can copy it right after creating it.
async function onboardingLink(customerId,{queryFn=query,activeForUser=null,settings=null,env=process.env}={}){
  const user=await queryFn(`SELECT user_id FROM customers WHERE id=$1`,[customerId]);
  const userId=user.rows[0]?.user_id;
  if(!userId)return null;
  const activation=require('../auth/account-activation');
  const row=await (activeForUser||activation.activeForUser)(userId,'customer_activation');
  if(!row)return null;
  const cfg=settings||await require('./operations-settings').get().catch(soft('platform/customer-360-compact .get', ()=>null));
  const base=secureActivationBase(cfg?.publicBaseUrl,env);
  return{url:base?activation.activationUrl(base,row.raw):null,path:`/activate/${encodeURIComponent(row.raw)}`,expiresAt:row.expires_at};
}

async function supplementary(customerId){
  const [media,request,financial,discord,plans,timelineData,onboarding]=await Promise.all([
    query(`SELECT ja.id,ja.jellyfin_username,ja.disabled,ja.is_primary,ja.password_setup_required,ja.password_reset_required,js.id server_id,js.name server_name,js.health_status,COALESCE(js.media_server_type,'jellyfin') media_server_type FROM jellyfin_accounts ja JOIN jellyfin_servers js ON js.id=ja.server_id WHERE ja.customer_id=$1 AND ja.account_purpose<>'stremio_internal' ORDER BY CASE COALESCE(js.media_server_type,'jellyfin') WHEN 'jellyfin' THEN 0 ELSE 1 END,ja.is_primary DESC,ja.created_at`,[customerId]).catch(soft('platform/customer-360-compact jellyfin_accounts', ()=>({rows:[]}))),
    requestUsers.requestAccessForCustomer(customerId).catch(soft('platform/customer-360-compact requestUsers.requestAccessForCustomer', ()=>null)),
    financialState.customerSnapshot(customerId).catch(soft('platform/customer-360-compact financialState.customerSnapshot', ()=>({identities:[],transactions:[],incidents:[],unlinkedCount:0}))),
    query(`SELECT COALESCE(cp.discord_user_id,c.discord_user_id) discord_user_id,c.discord_username FROM customers c LEFT JOIN customer_communication_preferences cp ON cp.customer_id=c.id WHERE c.id=$1`,[customerId]).catch(soft('platform/customer-360-compact customers', ()=>({rows:[]}))),
    query(`SELECT id,name,duration_days,price_minor,currency,billing_interval FROM plans WHERE active=TRUE AND archived_at IS NULL AND (effective_from IS NULL OR effective_from<=NOW()) AND (effective_until IS NULL OR effective_until>NOW()) AND audience IN('direct','both') AND COALESCE(is_addon,FALSE)=FALSE AND COALESCE(service_type,'jellyfin') IN ('jellyfin','stremio') ORDER BY sort_order,price_minor,name`).catch(soft('platform/customer-360-compact plans', ()=>({rows:[]}))),
    timeline.load(customerId).catch(soft('platform/customer-360-compact timeline.load', ()=>({auth:[],audit:[]}))),
    onboardingLink(customerId).catch(soft('platform/customer-360-compact onboardingLink', ()=>null))
  ]);
  return{media:media.rows,timelineData,request,payments:financial.transactions,paymentIncidents:financial.incidents,paymentIdentities:financial.identities,unlinkedPaymentCount:financial.unlinkedCount,discord:discord.rows[0]||null,plans:plans.rows,onboarding};
}

function portalEnrolForm(c,token){return `<details class="opInlineDetails"><summary>Enrol portal account…</summary><form class="opInlineForm" method="post" action="/admin/users/${encodeURIComponent(c.id)}/manage/portal/enrol" data-native-submit="true">${csrfHidden(token)}<label>Username<input class="input" name="username" minlength="3" maxlength="40" required value="${esc(c.display_name||'')}"></label><label>Email<input class="input" type="email" name="email" maxlength="254" required value="${esc(c.email||'')}"></label><small>Creates a disabled portal login and a recoverable onboarding link. The customer chooses the password.</small><button class="button primary sm">Enrol & create onboarding link</button></form></details>`;}
function holdsBlock(detail,token){
  const id=detail.customer.id,holds=detail.activeHolds||[];
  const rows=holds.length?holds.map(hold=>`<div class="opHold"><div><strong>${esc(String(hold.hold_type||'hold').replaceAll('_',' '))}</strong><span>${esc(hold.reason||'Access restricted')}</span></div>${String(hold.hold_type)==='payment_risk'?pill('Payment workflow','warn'):`<details class="miniMenu"><summary>Release…</summary><form method="post" action="/admin/users/${encodeURIComponent(id)}/access-holds/${encodeURIComponent(hold.id)}/release">${csrfHidden(token)}<input class="input" name="reason" minlength="5" maxlength="500" placeholder="Release reason" required><input class="input" name="confirmation" placeholder="Type RELEASE" required><button class="button secondary sm">Release hold</button></form></details>`}</div>`).join(''):'<div class="opEmpty">No active holds or suspensions.</div>';
  const guide='<div class="opHint"><strong>Pause</strong> = suspend or remove access (reversible). <strong>End</strong> = revoke, ban or delete.</div>';
  return `<div class="opSubhead"><strong>Access holds</strong>${pill(holds.length?`${holds.length} active`:'Clear',holds.length?'warn':'good')}</div>${rows}${guide}`;
}

// One card for the customer's own identity and restrictions: portal login, Discord link
// (edited from the Edit button in the header) and access holds / suspensions.
function onboardingBlock(onboarding){
  if(!onboarding)return'';
  const link=onboarding.url||onboarding.path;
  const until=onboarding.expiresAt?new Date(onboarding.expiresAt).toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'}):'';
  return `<div class="opOnboarding"><div class="opState"><span>Onboarding link</span><strong>${until?`valid until ${esc(until)}`:'active'}</strong></div><input class="input" type="text" readonly value="${esc(link)}" aria-label="Onboarding link"><div class="opActions"><button class="button primary sm" type="button" data-copy-value="${esc(link)}">Copy link</button><a class="button secondary sm" href="${esc(onboarding.path)}" target="_blank" rel="noopener noreferrer">Open</a></div></div>`;
}
function portalCard(detail,token,onboarding=null){
  const c=detail.customer,id=c.id,enrolled=Boolean(c.app_user_id),active=Boolean(c.login_active),verified=Boolean(c.email_verified_at),discordLinked=Boolean(c.discord_user_id);
  const body=`${stateRow('Username',esc(c.login_username||'Not enrolled'))}${stateRow('Email',esc(c.login_email||c.email||'—'))}${stateRow('Account',enrolled?pill(active?'Active':'Disabled',active?'good':'warn'):pill('Not enrolled','warn'))}${stateRow('Verification',pill(verified?'Verified':'Not verified',verified?'good':'warn'))}${stateRow('Discord',discordLinked?pill('Linked','good'):pill('Not linked',''))}${enrolled?'':portalEnrolForm(c,token)}${enrolled?onboardingBlock(onboarding):''}${holdsBlock(detail,token)}`;
  const actions=[`<a class="button secondary sm" href="/admin/users/${encodeURIComponent(id)}/edit-profile">Edit account</a>`,actionLink(id,'suspend','Add suspension')];
  if(enrolled){actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/activation/rotate`,onboarding?'New onboarding link':'Create onboarding link'));actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/email/${verified?'unverify':'verify'}`,verified?'Mark unverified':'Mark verified'));actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/portal/status`,active?'Disable portal':'Enable portal',{tone:active?'secondary':'primary',fields:{active:active?'0':'1'}}));}
  return card('Customer portal',enrolled?pill(active?'Active':'Disabled',active?'good':'warn'):'',body,actions.join(''),'','customer-portal');
}

function plansCard(detail,token,plans,pendingChange=null){
  const id=detail.customer.id,subs=detail.subscriptions||[],current=currentSubscriptions(detail);
  const pending= pendingChange ? `<div class="opItem pendingPlanChange"><div><strong>Pending plan change → ${esc(pendingChange.target_plan_name||pendingChange.target_plan_code||'Plan')}</strong><span>${pendingChange.effective_at?`Effective ${esc(dt(pendingChange.effective_at))}`:'Pending provider/customer action'} · ${esc(String(pendingChange.provider||'provider'))}</span></div>${pill(String(pendingChange.state||'pending').replaceAll('_',' '),'warn')}</div>` : '';
  const body=`${subs.length?subs.slice(0,6).map(sub=>`<div class="opItem"><div><strong>${esc(sub.plan_name||sub.plan_code||'Plan')}</strong><span>${esc(sub.source||'local')}${sub.current_period_end?` · ${esc(dt(sub.current_period_end))}`:''}</span></div>${pill(String(sub.status||'unknown').replaceAll('_',' '),['active','trialing'].includes(sub.status)?'good':sub.status==='past_due'?'warn':'')}</div>`).join(''):'<div class="opEmpty">No subscription records.</div>'}${pending}`;
  const actions=[];
  if(!current.length){
    // A lapsed customer still needs the quick fixes (e.g. "give them 7 more days") without
    // inventing a new paid plan, so keep Extend / Edit expiry on their latest Jellyfin plan.
    const lapsed=subs.find(sub=>!sub.superseded_by&&jellyfinPlan(sub));
    if(lapsed){
      actions.push(actionLink(id,'extend','Extend',{params:{subscriptionId:lapsed.id}}));
      actions.push(actionLink(id,'expiry','Edit expiry',{params:{subscriptionId:lapsed.id}}));
    }
  }
  if(current.length){
    const primary=current.find(s=>String(s.id)===String(detail.primaryEntitlement?.subscription_id))||current[0];
    const jellyfinPrimary=(jellyfinPlan(primary)?primary:null)||current.find(jellyfinPlan)||null;
    const trial=current.find(sub=>String(sub.status||'').toLowerCase()==='trialing'&&String(sub.billing_interval_snapshot||sub.billing_interval||'').toLowerCase()==='trial')||null;
    if(jellyfinPrimary){
      actions.push(customerLink(id,'change-plan','Change plan',{params:{subscriptionId:jellyfinPrimary.id}}));
      actions.push(actionLink(id,'extend','Extend',{params:{subscriptionId:jellyfinPrimary.id}}));
      actions.push(actionLink(id,'expiry','Edit expiry',{params:{subscriptionId:jellyfinPrimary.id}}));
    }
    if(trial)actions.push(actionLink(id,'reset-trial','Reset trial',{params:{subscriptionId:trial.id||trial.subscription_id}}));
    if(recurring(primary))actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/renewal`,primary.cancel_at_period_end?'Resume renewal':'Stop renewal',{fields:{enabled:primary.cancel_at_period_end?'1':'0'}}));
    if(pendingChange)actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/plan-change/cancel`,'Cancel pending change'));
    actions.push(customerLink(id,'subscriptions/revoke','Revoke a plan',{tone:'danger'}));
  }
  return card('Plans',pill(`${current.length} active`,current.length?'good':''),body,actions.join(''));
}

function authorityRows(authority){
  const isAdmin=authority?.authority==='admin';
  const desired=isAdmin?authority.desiredState:null;
  return `${stateRow('Authority',pill(isAdmin?'Admin':'Automatic',isAdmin?'warn':''))}${stateRow('Desired',isAdmin?pill(desired==='present'?'Present':'Removed',desired==='present'?'good':'bad'):esc('Automatic'))}`;
}
function authorityActions(id,token,service,authority){
  const isAdmin=authority?.authority==='admin',desired=isAdmin?authority.desiredState:null,actions=[];
  if(!(isAdmin&&desired==='present'))actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/service-authority/${service}/present`,'Grant / force access'));
  if(!(isAdmin&&desired==='absent'))actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/service-authority/${service}/removed`,'Remove access',{tone:'danger'}));
  if(isAdmin)actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/service-authority/${service}/automatic`,'Return to Automatic'));
  return actions;
}

function mediaCard(detail,token,media,authority){
  const id=detail.customer.id,jellyfin=media.filter(a=>a.media_server_type!=='emby'),emby=media.filter(a=>a.media_server_type==='emby');
  const body=`${authorityRows(authority)}${media.length?media.map(account=>`<div class="opItem"><div><strong>${esc(account.media_server_type==='emby'?'Emby':'Jellyfin')} · ${esc(account.jellyfin_username)}</strong><span>${esc(account.server_name||'Server')} · ${esc(account.disabled?'disabled':account.health_status||'active')}</span></div>${pill(account.disabled?'Disabled':'Enabled',account.disabled?'warn':'good')}</div>`).join(''):'<div class="opEmpty">No Jellyfin / Emby account (present or deleted - never left disabled indefinitely).</div>'}`;
  const actions=authorityActions(id,token,'jellyfin',authority);
  if(media.length){if(jellyfin.length)actions.push(`<a class="button secondary sm" href="/admin/customer-jellyfin-password?customerId=${encodeURIComponent(id)}">Reset Jellyfin password</a>`);if(jellyfin.length)actions.push(customerLink(id,'move-server','Move Jellyfin server'));}
  // The everyday way to re-sync a customer's plan, Jellyfin account and services. The one in the
  // recovery tools is the break-glass version that also clears blockers.
  actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/reconcile`,'Fix / reconcile access'));
  if(emby.length&&!jellyfin.length)actions.push('<span class="opActionNote">Emby-specific destructive/credential actions are not exposed unless backed by a safe service lifecycle route.</span>');
  return card(emby.length?'Jellyfin / Emby':'Jellyfin',pill(`${media.filter(a=>!a.disabled).length}/${media.length} enabled`,media.some(a=>!a.disabled)?'good':''),body,actions.join(''));
}

function stremioCard(detail,token,state,authority){
  const id=detail.customer.id,row=state?.row||null,status=String(row?.status||'not provisioned').replaceAll('_',' ');
  const body=`${authorityRows(authority)}${stateRow('Entitlement',row?pill(status,row.status==='active'?'good':'warn'):pill('Not provisioned','warn'))}${stateRow('Install access',esc(state?.manifestUrl?'Available':row?.status==='active'?'Rotate to recover':'Not issued'))}`;
  const actions=authorityActions(id,token,'stremio',authority);
  actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/stremio/install`,state?.recovered?'Rotate credentials':'Provision / re-provision'));
  if(row&&row.status!=='revoked')actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/stremio/revoke`,'Revoke install'));
  if(row)actions.push(buttonForm(token,`/admin/users/${encodeURIComponent(id)}/stremio-household/reset`,'Reset household/IP'));
  return card('Stremio',row?pill(status,row.status==='active'?'good':'warn'):pill('Not provisioned','warn'),body,actions.join(''));
}

function overseerrCard(detail,token,request,authority){
  const id=detail.customer.id,status=request?.status||'not provisioned',linked=Boolean(request?.external_user_id),eligible=Boolean(request?.entitlement_active);
  const body=`${authorityRows(authority)}${stateRow('Account',linked?esc(request.external_username||request.external_email||'Linked'):'Not created')}${stateRow('Access',pill(eligible&&!request?.access_suspended?'Enabled':'Not active',eligible&&!request?.access_suspended?'good':'warn'))}${request?.last_error?stateRow('Problem',esc(String(request.last_error).slice(0,120))):''}`;
  const actions=authorityActions(id,token,'overseerr',authority);
  actions.push(buttonForm(token,`/admin/request-users/${encodeURIComponent(id)}/sync`,linked?'Re-provision / resync':'Create / provision'));
  if(linked)actions.push(`<a class="button secondary sm" href="/admin/request-users">Open request-service manager</a>`);
  return card('Request service',pill(status==='not provisioned'?'Not set up':status,status==='synced'?'good':status==='failed'?'bad':'warn'),body,actions.join(''));
}

function dangerCard(detail,token,media,state){
  const id=detail.customer.id,actions=[],jellyfin=media.filter(a=>a.media_server_type!=='emby'),emby=media.filter(a=>a.media_server_type==='emby');
  if(jellyfin.length)actions.push(`<details class="dangerAction"><summary>Delete Jellyfin account(s)…</summary><p>Deletes customer Jellyfin account(s). It does not delete the portal customer, Emby account, payment history or unrelated service entitlements.</p>${actionLink(id,'delete-jellyfin','Review Jellyfin deletion',{tone:'danger'})}</details>`);
  if(state?.row&&state.row.status!=='revoked')actions.push(`<details class="dangerAction"><summary>Revoke Stremio installation…</summary><p>Invalidates the current Stremio installation credential. It does not delete the portal customer or payment history.</p>${buttonForm(token,`/admin/users/${encodeURIComponent(id)}/manage/stremio/revoke`,'Revoke Stremio install','danger')}</details>`);
  actions.push(`<details class="dangerAction"><summary>Delete customer completely…</summary><p>Permanent customer deletion uses the existing guarded deletion saga and requires typed confirmation before execution.</p>${customerLink(id,'delete-customer','Review permanent deletion',{tone:'danger'})}</details>`);
  if(emby.length)actions.push('<div class="dangerNote">Emby deletion is not exposed here because no independent, audited Emby account-deletion lifecycle was found.</div>');
  actions.push('<div class="dangerNote">Deleting an individual subscription record is not exposed until Fin-Fusion can prove provider, entitlement and history references can be removed without corrupting the customer record. Use immediate revoke for normal access removal.</div>');
  actions.push('<div class="dangerNote">Request-service account deletion is not exposed because the existing canonical request-service lifecycle suspends/resyncs accounts to preserve request history rather than deleting them.</div>');
  return card('Danger Zone',pill('Destructive','bad'),'<p class="opHint">Destructive corrections only. Normal cancellations and service revocation belong in the cards above.</p>',actions.join(''),'danger');
}

function watchDuration(row){const start=new Date(row.started_at||0).getTime(),end=new Date(row.ended_at||row.last_seen_at||0).getTime();if(!start||!end||end<=start)return'—';const sec=Math.round((end-start)/1000),hours=Math.floor(sec/3600),mins=Math.floor((sec%3600)/60);if(hours)return`${hours}h ${mins}m`;if(mins)return`${mins}m`;return`${Math.max(1,sec)}s`;}
function activityDisclosure(detail){const rows=(detail.playback||[]).slice(0,30);const body=rows.length?`<div class="compactTable playbackTable"><div class="compactTableHead playback"><span>When</span><span>Played</span><span>Watched</span><span>Client / device</span><span>Server</span><span>Method</span></div>${rows.map(row=>`<div class="compactTableRow playback"><span>${esc(dt(row.started_at))}</span><span><strong>${esc(row.item_name||'Unknown item')}</strong>${row.item_type?`<small>${esc(row.item_type)}</small>`:''}</span><span>${esc(watchDuration(row))}${row.progress_reported===false?' <span class="pill warn" title="This app only reported that playback started. The time shown is how long Jellyfin listed the session, not a measured watch time.">estimate</span>':''}</span><span>${esc([row.client_name,row.device_name].filter(Boolean).join(' · ')||'—')}</span><span>${esc(row.server_name||'—')}</span><span>${esc(String(row.playback_method||'—').replaceAll('_',' '))}</span></div>`).join('')}</div>`:'<div class="opEmpty">No playback activity recorded yet.</div>';return disclosure('Activity',`${rows.length} playback event${rows.length===1?'':'s'}`,body,{id:'customer-activity'});}
function stripeSearch(value){const id=String(value||'').trim();return id?`https://dashboard.stripe.com/search?query=${encodeURIComponent(id)}`:null;}
function providerReferences(row){const refs=[['Transaction',row.provider_transaction_id],['Reference',row.provider_reference_id],['Source',row.provider_source_id],['Customer',row.provider_customer_id]].filter(([,value])=>value);return refs.length?`<details class="providerRefs"><summary>Identifiers</summary>${refs.map(([label,value])=>{const href=row.provider==='stripe'?stripeSearch(value):null;return `<div class="providerRef"><small>${esc(label)}</small><code>${esc(value)}</code>${href?`<a class="providerJump" href="${esc(href)}" target="_blank" rel="noopener">Stripe ↗</a>`:''}</div>`;}).join('')}</details>`:'—';}
function paymentIdentityBlock(identities=[]){if(!identities.length)return'';return `<div class="paymentIdentityBar">${identities.map(item=>{const href=item.provider==='stripe'?stripeSearch(item.provider_customer_id):null;return `<span><strong>${esc(String(item.provider||'').toUpperCase())}</strong> <code>${esc(item.provider_customer_id)}</code>${href?` <a href="${esc(href)}" target="_blank" rel="noopener">Open Stripe ↗</a>`:''}</span>`;}).join('')}</div>`;}
function refundRecorder(detail,token){
  const id=detail.customer.id,plans=(detail.subscriptions||[]).filter(row=>!row.superseded_by&&!['stripe','paypal'].includes(String(row.source||'').toLowerCase())).slice(0,10);
  if(!plans.length)return'';
  const options=plans.map(row=>`<option value="${esc(row.id)}">${esc(row.plan_name_snapshot||row.plan_name||'Plan')} · ${esc(row.status||'')}${row.current_period_end?` · to ${esc(dt(row.current_period_end))}`:''}</option>`).join('');
  return `<details class="opInlineDetails recordRefund"><summary>Record a refund made outside the app…</summary><form class="opInlineForm" method="post" action="/admin/users/${encodeURIComponent(id)}/record-refund">${csrfHidden(token)}<p class="opHint">For refunds Fin-Fusion cannot see: crypto (Plisio) or cash. Stripe and PayPal refunds are recorded automatically when you refund in their dashboards. This moves no money. It records the refund, adjusts referral credit, and a full refund also ends the plan.</p><input type="hidden" name="submissionId" value="${esc(crypto.randomUUID())}"><label>Plan<select class="input" name="subscriptionId" required>${options}</select></label><label>Amount refunded<input class="input" name="amount" inputmode="decimal" required placeholder="10.00"></label><label>Why (required)<input class="input" name="reason" minlength="10" maxlength="500" required placeholder="e.g. Refunded in Stripe dashboard after duplicate charge"></label><label class="checkLine"><input type="checkbox" name="full" value="1"> Full refund — end this plan</label><label>Full refund only: type REFUND<input class="input" name="confirm" autocomplete="off" pattern="REFUND|"></label><button class="button secondary sm" type="submit">Record refund</button></form></details>`;
}
function paymentsDisclosure(rows,incidents=[],identities=[],unlinkedCount=0,recorder=''){
  const visibleRows=(rows||[]).slice(0,20),visibleIncidents=(incidents||[]).slice(0,20);
  const identityBody=paymentIdentityBlock(identities);
  const warning=Number(unlinkedCount||0)>0?`<div class="notice warn"><strong>${esc(unlinkedCount)} provider transaction${Number(unlinkedCount)===1?'':'s'} appear to belong to this customer but are not linked yet.</strong> The financial reconciliation job will repair unambiguous ownership automatically; investigate if this remains visible.</div>`:'';
  const transactionBody=visibleRows.length?`<div class="compactTable paymentTable"><div class="compactTableHead payment"><span>Date</span><span>Provider</span><span>Type / status</span><span>Amount</span><span>Provider IDs</span></div>${visibleRows.map(row=>`<div class="compactTableRow payment"><span>${esc(dt(row.occurred_at))}</span><span>${esc(row.provider||'—')}</span><span><strong>${esc(String(row.transaction_type||'payment').replaceAll('_',' '))}</strong><small>${esc(row.transaction_status||'—')}</small></span><span><strong>${esc(money(row.gross_amount_minor,row.currency))}</strong>${Number(row.fee_amount_minor||0)?`<small>Fee ${esc(money(row.fee_amount_minor,row.currency))} · net ${esc(money(row.net_amount_minor,row.currency))}</small>`:''}</span><div class="providerRefsCell">${providerReferences(row)}</div></div>`).join('')}</div>`:'<div class="opEmpty">No financial transactions recorded.</div>';
  const incidentBody=visibleIncidents.length?`<div class="paymentIncidents"><h4>Refunds, disputes & payment incidents</h4><div class="compactTable"><div class="compactTableHead incident"><span>When</span><span>Provider</span><span>Type</span><span>Status</span><span>Provider case ID</span></div>${visibleIncidents.map(row=>`<div class="compactTableRow incident"><span>${esc(dt(row.created_at))}</span><span>${esc(row.provider||'—')}</span><span>${esc(String(row.incident_type||'incident').replaceAll('_',' '))}</span><span>${esc(row.incident_status||'—')}${row.resolved_at?`<small>Resolved ${esc(dt(row.resolved_at))}</small>`:''}</span><div class="providerRefsCell">${row.provider_case_id?`<details class="providerRefs"><summary>Case ID</summary><code>${esc(row.provider_case_id)}</code></details>`:'—'}</div></div>`).join('')}</div></div>`:'';
  const openIncidents=(incidents||[]).filter(item=>!item.resolved_at).length;
  return disclosure('Payments',`${rows.length} transaction${rows.length===1?'':'s'} · ${incidents.length} incident${incidents.length===1?'':'s'}`,`${identityBody}${warning}${transactionBody}${incidentBody}${recorder}`,{id:'customer-payments',open:openIncidents>0||Number(unlinkedCount||0)>0});
}

function bytes(value){const n=Math.max(0,Number(value||0));if(n<1024)return n+' B';if(n<1024*1024)return (n/1024).toFixed(1)+' KB';if(n<1024*1024*1024)return (n/(1024*1024)).toFixed(1)+' MB';return (n/(1024*1024*1024)).toFixed(2)+' GB';}
function playbackPolicyDisclosure(detail){
  const events=(detail.policyEvents||[]).slice(0,50),downloads=(detail.downloads||[]).slice(0,50);
  const eventBody=events.length?`<div class="compactTable"><div class="compactTableHead policy"><span>When</span><span>Decision</span><span>Streams</span><span>Limit</span><span>Reason</span></div>${events.map(e=>`<div class="compactTableRow policy"><span>${esc(dt(e.created_at))}</span><span>${pill(e.decision||'unknown',e.decision==='stopped'?'bad':e.decision==='warned'?'warn':'good')}</span><span>${esc(e.stream_count??'—')}</span><span>${esc(e.stream_limit??'—')}</span><span><strong>${esc(e.reason||'No reason recorded')}</strong></span></div>`).join('')}</div>`:'<div class="opEmpty">No stream-limit decisions recorded.</div>';
  const downloadBody=downloads.length?`<div class="compactTable"><div class="compactTableHead download"><span>When</span><span>Item</span><span>Size</span><span>Client</span><span>Server</span><span>Source</span></div>${downloads.map(x=>`<div class="compactTableRow download"><span>${esc(dt(x.created_at))}</span><span><strong>${esc(x.item_name||'Unknown')}</strong></span><span>${esc(bytes(x.bytes))}</span><span>${esc(x.client_name||'—')}</span><span>${esc(x.server_name||'—')}</span><span>${esc(x.source||'—')}</span></div>`).join('')}</div>`:'<div class="opEmpty">No download telemetry recorded.</div>';
  const summary=`${events.length} stream decision${events.length===1?'':'s'} · ${esc(detail.downloadSummary?.downloads_30d||0)} downloads / 30d`;
  return disclosure('Playback policy & downloads',summary,`<h4>Stream-limit decisions</h4><p class="opHint">Why CAPTAiNFiN allowed, warned or stopped this customer's playback.</p>${eventBody}<h4 style="margin-top:14px">Downloads</h4><p class="opHint">${esc(detail.downloadSummary?.downloads_30d||0)} in the last 30 days · ${esc(bytes(detail.downloadSummary?.bytes_30d))}</p>${downloadBody}`,{id:'customer-playback'});
}

function logsDisclosure(detail,extra={}){
  const state=detail.provisioningState;
  const data=extra.timelineData||{};
  const entries=timeline.build({auth:data.auth||[],audit:data.audit||[],payments:extra.payments||[],incidents:extra.paymentIncidents||[],runs:(detail.runs||[]).slice(0,40)});
  const summary=`${entries.length} event${entries.length===1?'':'s'} · sign-ins, admin changes, payments, service`;
  return disclosure('Logs',summary,timeline.render(entries,{lastError:state?.last_error||''}),{id:'customer-logs'});
}

function styles(){return `<style>
.customer360Core{display:grid;gap:12px}.customer360Glance{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px}.customer360Glance>div{display:grid;gap:3px;padding:10px 11px;border:1px solid var(--border,#29333d);border-radius:9px;background:rgba(255,255,255,.018)}.customer360Glance span,.customer360Glance small,.customer360SectionLabel span,.customer360Group>summary span{color:var(--muted);font-size:.65rem}.customer360Glance strong{font-size:.78rem;overflow-wrap:anywhere}.customer360SectionLabel{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding-top:2px}.customer360SectionLabel strong{font-size:.78rem}.customer360Group{border-top:1px solid var(--border);padding-top:2px}.customer360Group>summary{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 3px;cursor:pointer;list-style:none}.customer360Group>summary::-webkit-details-marker{display:none}.customer360GroupBody{padding:0 0 10px}.customer360Danger>summary strong{color:var(--danger,#e16c72)}.opGrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;align-items:start}.opCard{border:1px solid var(--border,#29333d);border-radius:10px;background:rgba(255,255,255,.014);padding:11px;min-width:0}.opCardHead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}.opCardHead h2{font-size:.86rem;margin:0}.opCardBody{display:grid;gap:4px}.opState{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:3px 0;font-size:.72rem}.opState>span:first-child{color:var(--muted)}.opState strong{font-weight:700;text-align:right;overflow-wrap:anywhere}.opItem,.opHold{display:flex;justify-content:space-between;align-items:center;gap:9px;padding:7px 0;border-bottom:1px solid var(--border-soft,var(--border))}.opItem:last-child,.opHold:last-child{border-bottom:0}.opItem>div,.opHold>div{min-width:0}.opItem strong,.opHold strong{display:block;font-size:.74rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.opItem span,.opHold span{display:block;color:var(--muted);font-size:.65rem;margin-top:2px}.opActions{display:flex;gap:5px;flex-wrap:wrap;margin-top:9px}.opActions .button{min-height:26px;padding:4px 7px;font-size:.65rem}.opActionNote{font-size:.62rem;color:var(--muted);align-self:center}.opEmpty,.opHint,.dangerNote{font-size:.68rem;color:var(--muted);line-height:1.4}.danger{border-color:color-mix(in srgb,var(--danger,#e16c72) 42%,var(--border))}.dangerAction,.miniMenu,.opInlineDetails{margin-top:6px;border-top:1px solid var(--border);padding-top:6px}.dangerAction>summary,.miniMenu>summary,.opInlineDetails>summary{cursor:pointer;font-size:.69rem;font-weight:750;list-style:none}.dangerAction>summary::-webkit-details-marker,.miniMenu>summary::-webkit-details-marker,.opInlineDetails>summary::-webkit-details-marker{display:none}.dangerAction p{font-size:.65rem;color:var(--muted);margin:5px 0 7px}.miniMenu form,.opInlineForm{display:grid;gap:6px;margin-top:7px}.opInlineForm label{display:grid;gap:3px;font-size:.64rem;color:var(--muted)}.opInlineForm .input,.miniMenu .input{min-height:28px;padding:4px 6px;font-size:.66rem}.opInlinePair{display:grid;grid-template-columns:1fr 1fr;gap:6px}.opConfirm{display:flex!important;grid-template-columns:auto 1fr!important;align-items:flex-start;gap:6px!important}.opInlineForm small{color:var(--muted);font-size:.61rem}.opNested{margin-top:7px}.opNested>.section{margin:0;padding:0;border:0;background:transparent}.opNested>.section>.sectionHead{display:none}.opNested>.section>.sectionBody{padding:0}.opDisclosure{border-top:1px solid var(--border);opacity:.88}.opDisclosure>summary{display:flex;align-items:center;gap:10px;padding:11px 3px;cursor:pointer;list-style:none;font-size:.76rem;font-weight:800}.opDisclosure>summary::-webkit-details-marker{display:none}.opDisclosure>summary small{margin-left:auto;color:var(--muted);font-weight:500}.opChevron{color:var(--muted);transition:transform .12s ease}.opDisclosure[open] .opChevron{transform:rotate(90deg)}.opDisclosureBody{padding:0 0 12px}.compactTable{font-size:.68rem}.compactTableHead,.compactTableRow{display:grid;grid-template-columns:1.25fr .8fr 1fr .7fr .7fr;gap:8px;padding:6px 8px;border-bottom:1px solid var(--border)}.compactTableHead{font-weight:750;color:var(--muted)}.compactTableRow strong{display:block}.compactTableRow small{display:block;color:var(--muted);margin-top:2px}.compactTableHead.playback,.compactTableRow.playback{grid-template-columns:1.05fr 1.45fr .55fr 1.2fr .85fr .65fr}.compactTableHead.payment,.compactTableRow.payment{grid-template-columns:1fr .6fr 1fr .85fr 1.8fr}.compactTableHead.incident,.compactTableRow.incident{grid-template-columns:1fr .65fr 1.15fr .9fr 1.5fr}.compactTableHead.log,.compactTableRow.log{grid-template-columns:1.2fr 1.4fr .7fr 1.2fr}.compactTableHead.policy,.compactTableRow.policy{grid-template-columns:1.1fr .75fr .55fr .55fr 2fr}.compactTableHead.download,.compactTableRow.download{grid-template-columns:1fr 1.5fr .7fr 1fr 1fr .7fr}.providerRefsCell,.providerRefs{min-width:0}.providerRef{display:grid;grid-template-columns:58px minmax(0,1fr);gap:5px;align-items:start;margin-bottom:2px}.providerRefs>summary{cursor:pointer;color:var(--muted);font-size:.64rem}.providerRefs[open]>summary{margin-bottom:4px}.providerRef code,.providerRefs>code{font-size:.62rem;overflow-wrap:anywhere;word-break:break-all}.paymentIdentityBar{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px}.paymentIdentityBar span{font-size:.66rem;border:1px solid var(--border);border-radius:7px;padding:6px 8px}.paymentIdentityBar code{font-size:.62rem}.providerJump{margin-left:5px;font-size:.58rem}.paymentIncidents{margin-top:12px}.paymentIncidents h4{font-size:.7rem;margin:0 0 5px}@media(max-width:1499px){.opGrid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:920px){.opGrid{grid-template-columns:1fr}.customer360Glance{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:620px){.customer360Glance{grid-template-columns:1fr}.customer360SectionLabel,.customer360Group>summary{align-items:flex-start;flex-direction:column}.compactTableHead{display:none}.compactTableRow,.compactTableRow.log,.compactTableRow.playback,.compactTableRow.payment,.compactTableRow.incident{grid-template-columns:1fr 1fr}.opInlinePair{grid-template-columns:1fr}}
</style>`;}

async function render(detail,token,options={}){
  if(!detail?.customer?.id)return'';
  const customerId=detail.customer.id;
  const [extra,jellyfinAuthority,stremioAuthority,overseerrAuthority,freeInactivityStatus]=await Promise.all([
    supplementary(customerId),
    serviceDesiredState.resolveServiceDesiredState(customerId,'jellyfin').catch(soft('platform/customer-360-compact serviceDesiredState.resolveServiceDesiredState', ()=>({authority:'automatic',desiredState:null}))),
    serviceDesiredState.resolveServiceDesiredState(customerId,'stremio').catch(soft('platform/customer-360-compact serviceDesiredState.resolveServiceDesiredState', ()=>({authority:'automatic',desiredState:null}))),
    serviceDesiredState.resolveServiceDesiredState(customerId,'overseerr').catch(soft('platform/customer-360-compact serviceDesiredState.resolveServiceDesiredState', ()=>({authority:'automatic',desiredState:null}))),
    customerInactivityStatus.customerStatus(customerId).catch(soft('platform/customer-360-compact customerInactivityStatus.customerStatus', ()=>({applies:false})))
  ]);
  // Lane-aware "Permissions, libraries & requests…" remain available through the compact Jellyfin & Overseerr settings disclosure below.
  const accessHtml=await accessCards.accessLibrariesRequests(detail,token,options).catch(soft('platform/customer-360-compact accessCards.accessLibrariesRequests', ()=> ''));
  const hasJellyfinPlan=currentSubscriptions(detail).some(sub=>['jellyfin','bundle'].includes(String(sub.service_type_snapshot||sub.service_type||'jellyfin').toLowerCase()));
  const showAccessSettings=hasJellyfinPlan&&Boolean(accessHtml);
  const current=currentSubscriptions(detail),primary=current.find(sub=>String(sub.id)===String(detail.primaryEntitlement?.subscription_id))||current[0]||null;
  const activeMedia=extra.media.filter(account=>!account.disabled),openPaymentIncidents=extra.paymentIncidents.filter(item=>!item.resolved_at).length,holds=(detail.activeHolds||[]).length;
  const freeState=freeInactivityStatus?.applies?freeInactivityStatus:null;
  const freeActivity=freeState?`<div><span>Free activity</span><strong>${freeState.hasPlayback?`${esc(freeState.playbackMinutes)} / ${esc(freeState.policy.minimumPlaybackMinutes)} min`:'No playback yet'}</strong><small>${!freeState.globalEnforcementEnabled?(freeState.automationProtected?'Protected by administrator':freeState.currentlyPlaying?'Currently playing':freeState.policyEligible?'Policy threshold met · live safety check still required':'Not currently at the removal threshold'):freeState.automationProtected?'Protected by administrator':freeState.currentlyPlaying?'Currently playing':freeState.policyEligible?'Policy threshold met · enforcement will re-check live state':freeState.hasPlayback?`current ${esc(freeState.policy.playbackWindowDays)}d period`:`first play within ${esc(freeState.policy.firstPlaybackGraceDays)}d`}</small></div>`:'';
  // The hero already carries plan, billing and status. Keep only what no card shows: recent
  // playback, Free activity, and a billing tile when something needs attention.
  const billingIssue=openPaymentIncidents?`<div class="customer360GlanceWarn"><span>Billing</span><strong>${esc(openPaymentIncidents)} issue${openPaymentIncidents===1?'':'s'}</strong><small><a href="#customer-payments">Review payment incidents</a></small></div>`:'';
  const glance=`<section class="customer360Glance"><div><span>Last playback</span><strong>${esc(dt(detail.activitySummary?.last_playback_at))}</strong><small>${esc(detail.activitySummary?.sessions_30d||0)} sessions / 30d</small></div>${freeActivity}${billingIssue}</section>`;
  // One row, in the order an operator works: the customer, what they bought, then each service.
  const essentialCards=[portalCard(detail,token,extra.onboarding),plansCard(detail,token,extra.plans,options.pendingChange),mediaCard(detail,token,extra.media,jellyfinAuthority),stremioCard(detail,token,options.stremioInfo,stremioAuthority),overseerrCard(detail,token,extra.request,overseerrAuthority)];
  const advanced=showAccessSettings?disclosure('Advanced access settings','Libraries, Jellyfin policy and request permissions',`<div class="customer360GroupBody">${accessHtml}</div>`,{id:'customer-access-settings'}):'';
  const danger=disclosure('Destructive corrections','Delete accounts or permanently delete this customer',`<div class="customer360GroupBody">${dangerCard(detail,token,extra.media,options.stremioInfo)}</div>`,{id:'customer-destructive',tone:'danger'});
  const payments=paymentsDisclosure(extra.payments,extra.paymentIncidents,extra.paymentIdentities,extra.unlinkedPaymentCount,refundRecorder(detail,token));
  const core=`<div class="customer360Core" data-customer360-core>${glance}<div class="opGrid customer360Essentials">${essentialCards.join('')}</div>${payments}${advanced}<div class="customer360SectionLabel"><strong>History & diagnostics</strong><span>Read-only records</span></div>${activityDisclosure(detail)}${playbackPolicyDisclosure(detail)}${logsDisclosure(detail,extra)}<div class="customer360SectionLabel customer360AdminLabel"><strong>Admin tools</strong><span>Recovery and destructive actions</span></div><div data-customer-admin-tools>${danger}</div></div>`;
  return `${accessCards.styles()}${styles()}${timeline.styles()}<link rel="stylesheet" href="/css/admin-customer-folds.css">${core}`;
}

module.exports={render,supplementary,onboardingLink,secureActivationBase,portalCard,plansCard,mediaCard,stremioCard,overseerrCard,dangerCard,activityDisclosure,playbackPolicyDisclosure,paymentsDisclosure,logsDisclosure,styles,watchDuration,providerReferences,bytes};
