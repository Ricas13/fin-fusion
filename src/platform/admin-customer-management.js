'use strict';

const { soft } = require('./soft-failure');
const { handleUnreadableValue } = require('./unreadable-request');
const express=require('express');
const crypto=require('crypto');
const bcrypt=require('bcryptjs');
const {query}=require('../db');
const customerCommands=require('../customers/admin-customer-management-commands');
const csrf=require('../auth/csrf');
const activation=require('../auth/account-activation');
const stremio=require('../stremio/entitlements');
const managedEntitlements=require('../stremio/managed-entitlements');
const installRecovery=require('../stremio/install-credential-recovery');
const {customer360}=require('./customer-360');
const operations=require('./operations-settings');
const {esc}=require('./admin-html');

function gate(req,res,next){if(req.session?.authUserId&&req.session?.authRole==='admin'&&req.session?.adminId)return next();return res.redirect('/login?session=expired');}
function noStore(_req,res,next){res.setHeader('Cache-Control','no-store, private, max-age=0');res.setHeader('Pragma','no-cache');next();}
function text(value,max=500){return String(value||'').trim().slice(0,max);}
function tags(value){return [...new Set(String(value||'').split(/[\n,]/).map(v=>v.trim()).filter(Boolean).map(v=>v.slice(0,40)))].slice(0,20);}
function dt(value){if(!value)return'—';const d=new Date(value);return Number.isNaN(d.getTime())?'—':d.toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'});}
function managePath(id,anchor=''){return `/admin/users/${encodeURIComponent(id)}/manage${anchor}`;}
function accessPath(id,key='',message='',anchor=''){const notice=key?`&${encodeURIComponent(key)}=${encodeURIComponent(message)}`:'';return `/admin/users/${encodeURIComponent(id)}?tab=access${notice}${anchor}`;}
function redirect(res,id,key,message,anchor=''){return res.redirect(accessPath(id,key,message,anchor));}
function csrfInput(token){return `<input type="hidden" name="_csrf" value="${esc(token)}">`;}
function activeSubscriptions(detail){const now=Date.now();return(detail.subscriptions||[]).filter(s=>['active','trialing','past_due','paused'].includes(String(s.status||''))&&(!s.current_period_end||new Date(s.current_period_end).getTime()>now));}
function serviceType(detail){const e=detail.primaryEntitlement,s=detail.subscriptions?.[0];const primary=String(e?.service_type_snapshot||e?.service_type||s?.service_type||'jellyfin').toLowerCase();const hasStremio=activeSubscriptions(detail).some(row=>['stremio','bundle'].includes(String(row.service_type||'').toLowerCase()));if(primary==='bundle')return'bundle';if(primary==='stremio')return'stremio';if(primary==='jellyfin'&&hasStremio)return'bundle';return hasStremio?'stremio':'jellyfin';}
function stremioDeepLink(manifestUrl){const u=new URL(manifestUrl);return `stremio://${u.host}${u.pathname}${u.search}`;}
function scheduleManagedStremioProvision(credential){if(!credential)return;stremio.findByInstallToken(credential).then(entitlement=>entitlement?managedEntitlements.ensure(entitlement):null).catch(error=>console.warn('Managed Stremio pre-provisioning deferred:',error.message));}
function boolPill(value,on='Yes',off='No'){return `<span class="pill ${value?'good':'warn'}">${esc(value?on:off)}</span>`;}

async function activationState(req,detail){
  if(!detail.customer.app_user_id)return null;
  const row=await activation.activeForUser(detail.customer.app_user_id,'customer_activation').catch(soft('platform/admin-customer-management activation.activeForUser', ()=>null));
  if(!row)return null;
  try{return{...row,url:await operations.absoluteUrl(req,`/activate/${encodeURIComponent(row.raw)}`)};}catch(error){return{...row,url:null,urlError:error.message};}
}
async function stremioState(req,detail){
  const type=serviceType(detail);
  if(!['stremio','bundle'].includes(type))return null;
  const row=await stremio.current(detail.customer.id),recovered=row?.subscription_id?await installRecovery.current(detail.customer.id,{subscriptionId:row.subscription_id}).catch(soft('platform/admin-customer-management installRecovery.current', ()=>null)):null;
  let manifestUrl=null,deepLink=null;
  if(recovered?.credential){
    try{manifestUrl=await operations.absoluteUrl(req,`/stremio/${encodeURIComponent(recovered.credential)}/manifest.json`);deepLink=stremioDeepLink(manifestUrl);}catch(_){manifestUrl=null;deepLink=null;}
  }
  return{row,recovered,manifestUrl,deepLink};
}

function portalSection(d,token,activationInfo){
  const c=d.customer,id=c.id;
  if(!c.app_user_id){
    return `<section class="section" id="portal-access"><div class="sectionHead"><div><h2>Portal account & onboarding</h2><div class="muted">This customer record is not linked to a portal login yet.</div></div><span class="pill warn">Not enrolled</span></div><form class="formPanel" method="post" action="${managePath(id)}/portal/enrol" data-native-submit="true">${csrfInput(token)}<div class="formGrid"><div class="formGroup"><label>Portal username</label><input class="input" name="username" minlength="3" maxlength="40" required value="${esc(c.display_name||'')}"></div><div class="formGroup"><label>Email</label><input class="input" type="email" name="email" maxlength="254" required value="${esc(c.email||'')}"></div></div><div class="inlineHelp">Enrolment creates a disabled portal login and a recoverable one-time onboarding link. The customer chooses their own password.</div><button class="button" type="submit">Enrol customer & create onboarding link</button></form></section>`;
  }
  const active=Boolean(c.login_active),verified=Boolean(c.email_verified_at),completed=Boolean(c.password_changed_at);
  const link=activationInfo?.url;
  return `<section class="section" id="portal-access"><div class="sectionHead"><div><h2>Portal account & onboarding</h2><div class="muted">Account access, validation and recoverable onboarding.</div></div><div class="buttonRow">${boolPill(active,'Portal active','Portal disabled')}${boolPill(verified,'Email verified','Email not verified')}</div></div><div class="serverGrid"><div class="serverCard"><strong>${esc(c.login_username||'—')}</strong><div class="subText">${esc(c.login_email||c.email||'—')}</div><div class="subText">Last login: ${esc(dt(c.last_login_at))}</div></div><div class="serverCard"><strong>Onboarding</strong><div class="subText">${activationInfo?`Valid until ${esc(dt(activationInfo.expires_at))}`:(completed?'Account setup completed. Generate a new link if password/setup access is needed.':'No active onboarding link.')}</div></div></div>${link?`<div class="formGroup"><label>Current onboarding link</label><div class="codeBox" style="overflow-wrap:anywhere">${esc(link)}</div><div class="buttonRow"><button class="button secondary" type="button" data-copy-value="${esc(link)}">Copy onboarding link</button><a class="button secondary" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Open onboarding</a></div></div>`:activationInfo?.urlError?`<div class="notice error">${esc(activationInfo.urlError)}</div>`:''}<div class="buttonRow"><form class="plainForm" method="post" action="${managePath(id)}/activation/rotate" data-native-submit="true">${csrfInput(token)}<button class="button" type="submit">${activationInfo?'Regenerate onboarding link':'Create onboarding link'}</button></form>${verified?`<form class="plainForm" method="post" action="${managePath(id)}/email/unverify" data-native-submit="true">${csrfInput(token)}<button class="button secondary" type="submit">Mark email unverified</button></form>`:`<form class="plainForm" method="post" action="${managePath(id)}/email/verify" data-native-submit="true">${csrfInput(token)}<button class="button" type="submit">Validate email</button></form>`}${active?`<form class="plainForm" method="post" action="${managePath(id)}/portal/status" data-native-submit="true">${csrfInput(token)}<input type="hidden" name="active" value="0"><button class="button secondary" type="submit">Disable portal login</button></form>`:completed?`<form class="plainForm" method="post" action="${managePath(id)}/portal/status" data-native-submit="true">${csrfInput(token)}<input type="hidden" name="active" value="1"><button class="button" type="submit">Enable portal login</button></form>`:''}</div></section>`;
}

function stremioSection(d,token,state){
  if(!state)return'';
  const id=d.customer.id,row=state.row,recovered=state.recovered;
  const status=String(row?.status||'not installed');
  const linkBlock=state.manifestUrl?`<div class="formGroup"><label>Manifest / installation URL</label><div class="codeBox" style="overflow-wrap:anywhere">${esc(state.manifestUrl)}</div><div class="buttonRow"><button class="button secondary" type="button" data-copy-value="${esc(state.manifestUrl)}">Copy manifest URL</button><a class="button secondary" href="${esc(state.deepLink)}">Open in Stremio</a></div></div>`:row?.status==='active'?'<div class="operatorCallout warn"><strong>Current legacy install URL cannot be recovered.</strong> This credential predates encrypted recovery. Rotate it once below; the replacement URL will remain available here and on the customer Stremio page.</div>':'<div class="emptyCompact">No active Stremio installation yet.</div>';
  return `<section class="section" id="stremio-installation"><div class="sectionHead"><div><h2>Stremio installation</h2><div class="muted">Installation URL, entitlement state and last-use diagnostics.</div></div><span class="pill ${status==='active'?'good':'warn'}">${esc(status.replaceAll('_',' '))}</span></div><div class="serverGrid"><div class="serverCard"><strong>${esc(row?.token_hint||'—')}</strong><div class="subText">Credential hint · version ${esc(row?.token_version||'—')}</div></div><div class="serverCard"><strong>${esc(dt(row?.install_issued_at))}</strong><div class="subText">Install issued</div></div><div class="serverCard"><strong>${esc(dt(row?.last_manifest_at))}</strong><div class="subText">Last manifest request</div></div><div class="serverCard"><strong>${esc(dt(row?.last_stream_request_at))}</strong><div class="subText">Last stream request</div></div></div>${row?.last_error?`<div class="notice error">${esc(row.last_error)}</div>`:''}${linkBlock}<div class="buttonRow"><form class="plainForm" method="post" action="${managePath(id)}/stremio/install" data-native-submit="true">${csrfInput(token)}<button class="button" type="submit">${recovered?'Rotate installation URL':'Generate / rotate installation URL'}</button></form>${row&&row.status!=='revoked'?`<form class="plainForm" method="post" action="${managePath(id)}/stremio/revoke" data-native-submit="true">${csrfInput(token)}<button class="button secondary" type="submit">Revoke Stremio installation</button></form>`:''}</div><div class="inlineHelp">Rotating invalidates the previous Stremio URL immediately. The replacement credential is encrypted at rest and is only exposed to authenticated customer/admin workflows.</div></section>`;
}


function createAdminCustomerManagementRouter(){
  const r=express.Router();r.use('/admin/users',gate,noStore);
  r.get('/admin/users/:customerId/manage/context',async(req,res)=>{try{const d=await customer360(req.params.customerId);if(!d)return res.status(404).json({ok:false,error:'Customer not found'});const type=serviceType(d),hasJellyfinAccount=d.accounts.some(a=>a.account_purpose==='jellyfin');return res.json({ok:true,serviceType:type,hasJellyfinAccount,stremioEligible:type==='stremio'||type==='bundle',portalActive:Boolean(d.customer.login_active),portalEnrolled:Boolean(d.customer.app_user_id)});}catch(error){return handleUnreadableValue(error,req,res,()=>res.status(500).json({ok:false,error:'Customer context unavailable'}));}});
  r.get('/admin/users/:customerId/manage',(req,res)=>{const key=req.query.error?'error':req.query.message?'message':'',message=key?String(req.query[key]||''):'';return res.redirect(accessPath(req.params.customerId,key,message));});

  r.post('/admin/users/:customerId/manage/portal/enrol',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{const username=text(req.body.username,40),email=text(req.body.email,254).toLowerCase();if(!/^[A-Za-z0-9._-]{3,40}$/.test(username)||!email.includes('@'))throw new Error('Check the portal username and email.');const randomHash=await bcrypt.hash(crypto.randomBytes(32).toString('base64url'),12);const userId=await customerCommands.enrolPortal({customerId:req.params.customerId,username,email,passwordHash:randomHash,actorUserId:req.session.authUserId});const act=await activation.create({userId,purpose:'customer_activation',ttlDays:7,createdBy:req.session.authUserId});await customerCommands.setActivationDeadline(req.params.customerId,act.expires_at);return redirect(res,req.params.customerId,'message','Customer enrolled. The onboarding link is available below.');}catch(error){return redirect(res,req.params.customerId,'error',error.code==='23505'?'That username or email already exists.':error.message);}});

  r.post('/admin/users/:customerId/manage/account',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{const username=text(req.body.username,40),email=text(req.body.email,254).toLowerCase(),displayName=text(req.body.displayName,100)||null,phone=text(req.body.phone,40)||null,country=text(req.body.countryCode,2).toUpperCase(),timezone=text(req.body.timezone,80)||null,discordUserId=text(req.body.discordUserId,32)||null,discordUsername=text(req.body.discordUsername,100)||null,referralSource=text(req.body.referralSource,120)||null,registrationSource=text(req.body.registrationSource,40)||null,nextTags=tags(req.body.tags),note=text(req.body.note,2000)||null;if(country&&!/^[A-Z]{2}$/.test(country))throw new Error('Country code must be two letters.');await customerCommands.updateAccount(req.params.customerId,{username,email,displayName,phone,countryCode:country,timezone,discordUserId,discordUsername,referralSource,registrationSource,tags:nextTags,note},{actorUserId:req.session.authUserId});return redirect(res,req.params.customerId,'message','Customer details saved.');}catch(error){return redirect(res,req.params.customerId,'error',error.code==='23505'?'That portal username or email is already in use.':error.message);}});

  r.post('/admin/users/:customerId/manage/email/verify',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{await customerCommands.setEmailVerified(req.params.customerId,true,{actorUserId:req.session.authUserId});return redirect(res,req.params.customerId,'message','Email marked as verified.');}catch(error){return redirect(res,req.params.customerId,'error',error.message);}});
  r.post('/admin/users/:customerId/manage/email/unverify',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{await customerCommands.setEmailVerified(req.params.customerId,false,{actorUserId:req.session.authUserId});return redirect(res,req.params.customerId,'message','Email marked as unverified.');}catch(error){return redirect(res,req.params.customerId,'error',error.message);}});

  r.post('/admin/users/:customerId/manage/activation/rotate',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{const userId=await customerCommands.portalUserId(req.params.customerId);if(!userId)throw new Error('Enrol this customer in the portal first.');const act=await activation.create({userId,purpose:'customer_activation',ttlDays:7,createdBy:req.session.authUserId});await customerCommands.setActivationDeadline(req.params.customerId,act.expires_at);return redirect(res,req.params.customerId,'message','New onboarding link created: copy it from the Customer portal card. The previous unused link no longer works.','#customer-portal');}catch(error){return redirect(res,req.params.customerId,'error',error.message);}});

  r.post('/admin/users/:customerId/manage/portal/status',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{const next=req.body.active==='1';await customerCommands.setPortalStatus(req.params.customerId,next,{actorUserId:req.session.authUserId});return redirect(res,req.params.customerId,'message',next?'Portal login enabled.':'Portal login disabled, existing sessions invalidated, and unused onboarding links revoked.');}catch(error){return redirect(res,req.params.customerId,'error',error.message);}});

  // Reconciliation is owned by admin-customer-access-holds.js so both route
  // spellings share the blocker-aware canonical handler and Stremio is not
  // reconciled a second time here.
  r.post('/admin/users/:customerId/manage/stremio/install',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{const issued=await stremio.issueInstallation(req.params.customerId,{actorUserId:req.session.authUserId});scheduleManagedStremioProvision(issued.credential);await query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'admin.customer.stremio.install.rotate','customer',$2,$3::jsonb)`,[req.session.authUserId,req.params.customerId,JSON.stringify({entitlementId:issued.entitlement.id,tokenVersion:issued.entitlement.token_version})]);return redirect(res,req.params.customerId,'message','Stremio installation URL generated. Any previous URL is now invalid.','#stremio-installation');}catch(error){return redirect(res,req.params.customerId,'error',`Stremio installation could not be generated: ${String(error.message||error).slice(0,300)}`,'#stremio-installation');}});
  r.post('/admin/users/:customerId/manage/stremio/revoke',async(req,res)=>{if(!csrf.verify(req))return res.status(403).send('Invalid security token');try{await stremio.revoke(req.params.customerId);await managedEntitlements.revokeCustomerInactiveMappings(req.params.customerId);await query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'admin.customer.stremio.install.revoke','customer',$2,'{}'::jsonb)`,[req.session.authUserId,req.params.customerId]);return redirect(res,req.params.customerId,'message','Stremio installation revoked.','#stremio-installation');}catch(error){return redirect(res,req.params.customerId,'error',error.message,'#stremio-installation');}});
  return r;
}

module.exports={createAdminCustomerManagementRouter,serviceType,stremioDeepLink,activationState,stremioState,portalSection,stremioSection};