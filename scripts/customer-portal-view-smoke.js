'use strict';

const assert=require('assert');
const fs=require('fs');
const path=require('path');
const ejs=require('ejs');

(async()=>{
  const root=path.join(__dirname,'..');
  const checkoutJs=fs.readFileSync(path.join(root,'public','js','customer-checkout.js'),'utf8');
  const librarySelection=fs.readFileSync(path.join(root,'src','platform','customer-library-selection.js'),'utf8');
  const future=new Date(Date.now()+86400000);
  const currentPlan={id:'plan-1',plan_id:'plan-1',subscription_id:'sub-local-premium',name:'Monthly',plan_name:'Monthly',code:'monthly',service_type:'jellyfin',status:'active',source:'manual',current_period_end:future,streams:3,allow_downloads:true,allow_video_transcoding:false,is_free_tier:false};
  const freePlan={id:'free-1',plan_id:'free-1',subscription_id:'sub-local-free',name:'Free Server',plan_name:'Free Server',code:'free-server',service_type:'jellyfin',status:'active',source:'free_claim',current_period_end:new Date('9999-12-31'),streams:1,is_free_tier:true};
  const stremioPlan={id:'stremio-1',plan_id:'stremio-1',subscription_id:'sub-local-stremio',name:'Stremio Monthly',plan_name:'Stremio Monthly',code:'stremio-month',service_type:'stremio',status:'active',source:'manual',current_period_end:future,streams:1,is_free_tier:false};
  const libraryProfiles=[
    {accountId:'account-free',serverName:'Free Server',username:'viewer1-free',accessLane:'free',available:['Movies','TV'],selected:['Movies']},
    {accountId:'account-premium',serverName:'Premium',username:'viewer1',accessLane:'primary',available:['Movies','TV','Anime'],selected:['Movies','TV']}
  ];
  const locals={siteName:'Test Streams',currency:'USD',portal:{customer:{login_username:'viewer1',display_name:'Viewer One'},subscriptions:[{id:'sub-local-free',plan_id:'free-1',plan_name:'Free Server',status:'active',source:'free_claim',current_period_end:new Date('9999-12-31'),is_free_tier:true,service_type:'jellyfin',billing_interval:'month',streams:1},{id:'sub-local-premium',plan_id:'plan-1',plan_name:'Monthly',status:'active',source:'manual',current_period_end:future,is_free_tier:false,service_type:'jellyfin',billing_interval:'month',streams:3},{id:'sub-local-stremio',plan_id:'stremio-1',plan_name:'Stremio Monthly',status:'active',source:'manual',current_period_end:future,is_free_tier:false,service_type:'stremio',billing_interval:'month',streams:1}],accounts:[{id:'account-free',jellyfin_username:'viewer1-free',disabled:false,access_lane:'free',server_name:'Free Server',server_class:'free',public_url:'https://free.example.test',password_setup_required:false,media_server_type:'jellyfin'},{id:'account-premium',jellyfin_username:'viewer1',disabled:false,is_primary:true,access_lane:'primary',server_name:'Premium',server_class:'premium',public_url:'https://premium.example.test',password_setup_required:false,media_server_type:'jellyfin'}],providers:[],referralCode:'ABC123',referralsEnabled:true},currentPlan,freePlan,stremioPlan,embyPlan:null,plans:[{id:'plan-1',code:'monthly',name:'Monthly',service_type:'jellyfin',billing_interval:'month',duration_days:30,price_minor:600,currency:'USD',description:'Monthly access',streams:3,allow_downloads:true,allow_video_transcoding:false,payment_options:[]},{id:'plan-2',code:'yearly',name:'Yearly',service_type:'jellyfin',billing_interval:'year',duration_days:365,price_minor:5000,currency:'USD',description:'Yearly access',streams:3,allow_downloads:true,allow_video_transcoding:false,payment_options:[]}],stripeEnabled:false,paypalEnabled:false,plisioEnabled:false,overseerrUrl:null,requestAccess:null,requestSyncConfigured:false,libraryProfiles,provisioningState:{status:'healthy',last_error:null,next_attempt_at:null},hasJellyfin:true,hasStremio:true,hasEmby:false,jellyfinAccounts:[],embyAccounts:[],deliveryType:'jellyfin',permanentAccess:false,stremioHousehold:null,stremioInstallUrl:'stremio://store.example.test/stremio/token/manifest.json',stremioManifestUrl:'https://store.example.test/stremio/token/manifest.json',welcome:false,csrfToken:'csrf-test',message:null,error:null,openCheckout:null};
  locals.jellyfinAccounts=locals.portal.accounts.slice();

  const html=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),locals);
  assert.match(html,/Everything you have, in one place/);assert.match(html,/Your active access/);assert.match(html,/Free Server/);assert.match(html,/Premium Jellyfin/);assert.match(html,/Stremio Monthly/);assert.match(html,/Open Free Jellyfin/);assert.match(html,/Open Premium Jellyfin/);assert(!html.includes('Install in Stremio'),'Home must not render a Stremio install CTA');assert(!html.includes('id="stremio-access"'),'Home must not render the Stremio setup panel');assert(!html.includes('Installation manifest'),'Home must not expose the private manifest');assert.match(html,/href="\/account\/activity">Activity/);assert.match(html,/href="\/account\/access">Manage access/);assert.match(html,/Plans &amp; payments/);assert(!html.includes('Enabled libraries'),'Home must not duplicate library management owned by My Access');assert(!html.includes('/account/libraries/account-free'),'Home must not render Jellyfin library forms');assert(!html.includes('/account/libraries/account-premium'),'Home must not render Jellyfin library forms');assert.match(html,/Affiliate · copy referral link/);assert.match(html,/href="\/account\/communications">Notifications/);assert.match(html,/customerSidebar/);assert.match(html,/customer-checkout\.js/);assert.strictEqual((html.match(/data-promo-input/g)||[]).length,2,'Each paid plan card must expose its own promo field');assert(!html.includes('Invalid Date'),'Portal must never render Invalid Date');

  const queuedStart=new Date(Date.now()+40*86400000),queuedEnd=new Date(Date.now()+70*86400000);
  const queued=[{subscription_id:'queued-only',plan_name:'Future premium purchase',service_type:'jellyfin',starts_at:queuedStart,access_expires_at:queuedEnd}];
  const queuedHtml=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,queuedPaidPurchases:queued});
  assert.match(queuedHtml,/Your upcoming purchases/);
  assert.match(queuedHtml,/Future premium purchase/);
  assert.match(queuedHtml,/Scheduled start/);
  assert.match(queuedHtml,/Scheduled end/);
  const activeMarkup=queuedHtml.slice(queuedHtml.indexOf('aria-label="Active access"'),queuedHtml.indexOf('aria-label="Upcoming purchases"'));
  assert(!activeMarkup.includes('Future premium purchase'),'a future purchase must not appear as currently active');
  assert(!html.includes('Your upcoming purchases'),'hide the section when empty');
  const extensionEnd=new Date(Date.now()+2*86400000);
  const expiredPeriodEnd=new Date(Date.now()-86400000);
  const extendedPlan={...currentPlan,id:'sub-extended',subscription_id:'sub-extended',status:'expired',current_period_end:expiredPeriodEnd,access_expires_at:extensionEnd,service_extension_days:3};
  const extensionHtml=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{
    ...locals,
    portal:{...locals.portal,subscriptions:[extendedPlan]},
    currentAccessRows:[extendedPlan],
    currentPlan:extendedPlan,
    freePlan:null,
    stremioPlan:null,
    hasStremio:false
  });
  assert.match(extensionHtml,/Extended access/,'extension-backed entitlement must remain visible after the provider period/status has ended');
  assert.match(extensionHtml,/Access until/,'extension-backed entitlement must display its canonical access expiry');
  assert(!extensionHtml.includes('No active access.'),'extension-backed entitlement must not be dropped by template-local live checks');

  const withHousehold=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,stremioHousehold:{accessModel:'Unlimited streams · Unlimited devices · 2 household connections',replacementState:{allowed:true,message:'You can change the registered household connection now.'}}});
  assert(!withHousehold.includes('Unlimited streams · Unlimited devices · 2 household connections'),'Home must not render Stremio household setup details');assert(!withHousehold.includes('Use a different household connection'),'Home must not render the Stremio household replacement control');assert(!withHousehold.includes('/account/stremio/reset-household'),'Home must not own Stremio household mutations');

  const withSeerr=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,overseerrUrl:'https://requests.example.test',requestSyncConfigured:true,requestAccess:{external_user_id:'42',password_reset_required:false}});
  assert.match(withSeerr,/Request content/);assert(!withSeerr.includes('Sync portal password to Seerr'),'Home must not duplicate Seerr credential controls owned by My Access');assert(!withSeerr.includes('currentPortalPassword'),'Home must not render portal-password sync fields');

  const withOpenCheckout=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,openCheckout:{id:'intent-1',provider:'stripe'}});
  assert.match(withOpenCheckout,/You have a checkout in progress/);assert.match(withOpenCheckout,/\/account\/checkout\/cancel-open/);
  assert(!html.includes('You have a checkout in progress'),'Default render (no open checkout) must not show the cancel-checkout banner');

  const pending=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,portal:{...locals.portal,accounts:[]},jellyfinAccounts:[],libraryProfiles:[],provisioningState:{status:'blocked',last_error:'No suitable Jellyfin server is available for this plan right now.',next_attempt_at:new Date(Date.now()+600000)},stremioInstallUrl:null,stremioManifestUrl:null});
  assert(!pending.includes('Retry setup'),'Home must not duplicate Jellyfin provisioning controls owned by My Access');assert(!pending.includes('Create Stremio link')&&!pending.includes('Create installation link'),'Home must not offer Stremio setup actions even when the link is missing');

  const stremioOnly=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,portal:{...locals.portal,subscriptions:[locals.portal.subscriptions[2]],accounts:[]},currentPlan:null,freePlan:null,hasJellyfin:false,jellyfinAccounts:[],libraryProfiles:[]});
  assert.match(stremioOnly,/Stremio Monthly/);assert.match(stremioOnly,/Your active access/);assert.match(stremioOnly,/href="\/account\/access">Manage access/);assert(!stremioOnly.includes('Install in Stremio'),'Stremio-only Home must remain summary/navigation only');

  const embyPlan={id:'emby-1',plan_id:'emby-1',subscription_id:'sub-local-emby',name:'Emby Share Monthly',plan_name:'Emby Share Monthly',code:'emby-share-month',service_type:'emby',status:'active',source:'manual',current_period_end:future,streams:2,is_free_tier:false};
  const embySubscription={id:'sub-local-emby',plan_id:'emby-1',plan_name:'Emby Share Monthly',status:'active',source:'manual',current_period_end:future,is_free_tier:false,service_type:'emby',billing_interval:'month',streams:2};
  const embyAccount={id:'account-emby',jellyfin_username:'viewer1-emby',disabled:false,is_primary:false,access_lane:'primary',server_name:'Emby Share 1',server_class:'premium',public_url:'https://emby.example.test',password_setup_required:true,media_server_type:'emby'};
  const embyOnly=await ejs.renderFile(path.join(root,'views','customer','dashboard.ejs'),{...locals,portal:{...locals.portal,subscriptions:[embySubscription],accounts:[embyAccount]},currentPlan:null,freePlan:null,stremioPlan:null,embyPlan,hasJellyfin:false,hasStremio:false,hasEmby:true,jellyfinAccounts:[],embyAccounts:[embyAccount],libraryProfiles:[],stremioInstallUrl:null,stremioManifestUrl:null});
  assert.match(embyOnly,/Emby Shares/);assert.match(embyOnly,/Emby Share Monthly/);assert.match(embyOnly,/accessType">Emby Share/);assert.match(embyOnly,/Emby server/);assert.match(embyOnly,/Choose an Emby password/);assert.match(embyOnly,/Save Emby password/);

  const freePlace={waiting:false,position:null,blockedUntilLabel:''},onboardingLocals={siteName:'Test Streams',portal:{customer:{login_username:'newviewer'}},currency:'USD',csrfToken:'csrf-test',message:null,error:null,openCheckout:null,stripeEnabled:true,paypalEnabled:true,plisioEnabled:true,plans:[{id:'free-1',code:'free-server',name:'Free Server',audience:'direct',service_type:'jellyfin',is_free_tier:true,billing_interval:'custom',price_minor:0,currency:'USD',streams:1,capacity:{soldOut:false,remaining:5,limit:10},payment_options:[]},{id:'paid-1',code:'monthly',name:'Monthly',audience:'direct',service_type:'jellyfin',billing_interval:'month',price_minor:600,currency:'USD',streams:3,capacity:{soldOut:false,remaining:50,limit:60},payment_options:[{provider:'stripe',checkoutMode:'payment'},{provider:'stripe',checkoutMode:'subscription'},{provider:'paypal',checkoutMode:'payment'},{provider:'paypal',checkoutMode:'subscription'},{provider:'plisio',checkoutMode:'payment'}]},{id:'stremio-1',code:'stremio-month',name:'Stremio Monthly',audience:'direct',service_type:'stremio',billing_interval:'month',price_minor:500,currency:'USD',streams:1,capacity:{soldOut:false,remaining:20,limit:20},payment_options:[]}]};
  const renderOnboarding=extra=>ejs.renderFile(path.join(root,'views','customer','onboarding.ejs'),{...onboardingLocals,freePlace,...extra});
  const onboarding=await renderOnboarding();
  const fullFree=onboardingLocals.plans.map(plan=>plan.is_free_tier?{...plan,capacity:{soldOut:true,remaining:0,limit:10}}:plan);
  assert(onboarding.includes('action="/account/claim-free/free-server"')&&!onboarding.includes('free-waitlist'),'an open Free Server place is claimed directly');
  const full=await renderOnboarding({plans:fullFree});
  assert(full.includes('action="/account/free-waitlist/join"')&&!full.includes('/account/claim-free/'),'a full Free Server offers the waiting list');
  const waiting=await renderOnboarding({freePlace:{...freePlace,waiting:true,position:4}});
  assert(waiting.includes('You are number 4 on the waiting list')&&waiting.includes('action="/account/free-waitlist/leave"')&&!waiting.includes('/account/claim-free/'),'a waiting customer sees their position');
  const blocked=await renderOnboarding({freePlace:{...freePlace,blockedUntilLabel:'2 January 2027'}});
  assert(blocked.includes('2 January 2027')&&!blocked.includes('/account/claim-free/')&&!blocked.includes('free-waitlist'),'a customer in the short wait sees when it ends');
  assert.match(onboarding,/Free Server Plans/);assert.match(onboarding,/Paid Plans/);assert.match(onboarding,/Stremio Plans/);assert.match(onboarding,/All paid prices use <strong>USD<\/strong>/);assert.match(onboarding,/Continue with Stripe/);assert.match(onboarding,/Continue with PayPal/);assert(!onboarding.includes('Stripe · One-off payment'),'Provider-first onboarding must not expose a separate Stripe one-off button');assert(!onboarding.includes('Stripe · Subscription'),'Provider-first onboarding must not expose a separate Stripe subscription button');assert(!onboarding.includes('PayPal · One-off payment'),'Provider-first onboarding must not expose a separate PayPal one-off button');assert(!onboarding.includes('PayPal · Subscription'),'Provider-first onboarding must not expose a separate PayPal subscription button');assert.doesNotMatch(onboarding,/plisio/i,'the retired crypto gateway must not be offered');assert.strictEqual((onboarding.match(/data-promo-input/g)||[]).length,2,'Each paid onboarding plan card must expose its own promo field');assert.match(onboarding,/data-promo-target/);assert.match(onboarding,/customer-checkout\.js/);
  const stripeForm=(onboarding.match(/<form class="plainForm checkoutForm" method="post" action="\/account\/checkout\/stripe">[\s\S]*?<\/form>/)||[])[0]||'';
  const paypalForm=(onboarding.match(/<form class="plainForm checkoutForm" method="post" action="\/account\/checkout\/paypal">[\s\S]*?<\/form>/)||[])[0]||'';
  assert(stripeForm,'Onboarding must render a Stripe checkout form when Stripe is available');assert(!stripeForm.includes('name="checkoutMode"'),'Stripe onboarding must defer one-off vs subscription selection to flexible checkout');
  assert(paypalForm,'Onboarding must render a PayPal checkout form when PayPal is available');assert(!paypalForm.includes('name="checkoutMode"'),'PayPal onboarding must defer one-off vs subscription selection to flexible checkout');
  assert(checkoutJs.includes('function statusNodeFor(input)')&&checkoutJs.includes("node=document.createElement('div')")&&checkoutJs.includes("node.dataset.promoStatus=''"),'checkout helper must create promo feedback when onboarding does not render a status node');
  assert(checkoutJs.includes('The exact discounted amount will be confirmed before payment.'),'variant-capable onboarding must validate promos without displaying an incorrect base-plan discount');
  assert(librarySelection.includes('Customer library selection saved but Jellyfin reconciliation failed:'),'library reconciliation failures must be logged instead of swallowed');
  assert(librarySelection.includes('Library selection was saved, but Jellyfin could not be updated right now.'),'library save must distinguish persisted selection from applied Jellyfin policy');
  assert(!librarySelection.includes('try { await provisioning.reconcileCustomer(req.session.customerId); } catch (_) {}'),'library save must not silently swallow reconciliation failures');
  console.log('customer portal view smoke: ok');
})().catch(error=>{console.error(error);process.exit(1);});
