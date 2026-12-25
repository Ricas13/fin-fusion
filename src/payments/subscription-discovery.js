'use strict';

const Stripe = require('stripe');
const { query } = require('../db');
const providerSettings = require('./provider-settings');
const providerHttp = require('./provider-http');
const lifecycle = require('./lifecycle');
const billingMode = require('./subscription-billing-mode');
const unlinkedPaidTerm = require('./unlinked-paid-term');
const financialState = require('./provider-financial-state');

const MAX_REMOTE_SUBSCRIPTIONS = 5000;
const MAX_PROVIDER_PAGES = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PAYPAL_DISCOVERY_DAYS = 1095;
const PAYPAL_SCAN_LIMITS = Object.freeze({ timeout: 45000, maxResponseBytes: 16 * 1024 * 1024 });
const PAYPAL_TRANSACTION_TYPES = Object.freeze(['T0002', 'T0003']);
const STRIPE_CURRENT = new Set(['active', 'trialing', 'past_due', 'paused', 'unpaid']);
const PAYPAL_CURRENT = new Set(['ACTIVE', 'SUSPENDED']);

function clean(value, max = 500) { return String(value == null ? '' : value).trim().slice(0, max); }
function emailKey(value) { return clean(value, 320).toLowerCase(); }
function objectId(value) { return typeof value === 'string' ? clean(value, 255) : clean(value?.id, 255); }
// billing_mode remains the authoritative local commercial contract. Discovery
// additionally requires a real provider recurring object before calling a row
// "linked", so legacy/corrupt pi_/PAY-* references stay repairable.
function recurringId(provider, id) {
    // Keep the stored representation intact for validation. Trimming here would
    // hide a whitespace-corrupted provider ID from the repair queue even though
    // provider API calls use the literal durable identifier.
    return billingMode.validRecurringProviderId(provider, String(id == null ? '' : id).slice(0, 255));
}
function localRecurring(row) {
    return billingMode.isRecurring(row) && recurringId(String(row?.source || '').toLowerCase(), row?.provider_subscription_id);
}
function endingWithoutRenewal(row) {
    return !localRecurring(row) && unlinkedPaidTerm.fixedTermWithoutProvider(row);
}
function needsProviderLink(row) {
    return !localRecurring(row) && !endingWithoutRenewal(row);
}
function currentRemote(remote) {
    if (remote?.provider === 'stripe') return STRIPE_CURRENT.has(String(remote.status || '').toLowerCase());
    if (remote?.provider === 'paypal') return PAYPAL_CURRENT.has(String(remote.status || '').toUpperCase());
    return false;
}

function stripePeriod(subscription) {
    const ends = (subscription?.items?.data || []).map(item => Number(item.current_period_end)).filter(Number.isFinite);
    const end = ends.length ? Math.max(...ends) : Number(subscription?.current_period_end);
    return Number.isFinite(end) ? new Date(end * 1000) : null;
}
function normalizeStripeSubscription(subscription, customer = null) {
    const customerObject = customer || (subscription?.customer && typeof subscription.customer === 'object' ? subscription.customer : null);
    return {
        provider: 'stripe',
        id: clean(subscription?.id, 255),
        providerCustomerId: objectId(subscription?.customer),
        email: clean(customerObject?.email, 320) || null,
        status: clean(subscription?.status, 60).toLowerCase(),
        periodEnd: stripePeriod(subscription),
        cancelAtPeriodEnd: Boolean(subscription?.cancel_at_period_end),
        externalPlanIds: Array.from(new Set((subscription?.items?.data || []).map(item => objectId(item?.price)).filter(Boolean)))
    };
}
function normalizePayPalSubscription(subscription) {
    const next = subscription?.billing_info?.next_billing_time ? new Date(subscription.billing_info.next_billing_time) : null;
    return {
        provider: 'paypal',
        id: clean(subscription?.id, 255),
        providerCustomerId: clean(subscription?.subscriber?.payer_id, 255) || null,
        email: clean(subscription?.subscriber?.email_address, 320) || null,
        status: clean(subscription?.status, 60).toUpperCase(),
        periodEnd: next && !Number.isNaN(next.getTime()) ? next : null,
        cancelAtPeriodEnd: String(subscription?.status || '').toUpperCase() === 'CANCELLED',
        externalPlanIds: clean(subscription?.plan_id, 255) ? [clean(subscription.plan_id, 255)] : []
    };
}

async function premiumEntitlements() {
    const result = await query(`
        SELECT e.customer_id,e.subscription_id,e.plan_id,e.status,e.source,e.current_period_end,e.cancel_at_period_end,
               e.provider_customer_id,e.provider_subscription_id,e.provider_price_id_snapshot,e.server_class,
               s.billing_mode,s.commercial_snapshot,
               COALESCE(NULLIF(e.service_type_snapshot,''),e.service_type) AS service_type,
               COALESCE(e.price_minor_snapshot,e.price_minor,0) AS price_minor,
               COALESCE(NULLIF(e.plan_name_snapshot,''),e.name) AS plan_name,
               COALESCE(NULLIF(e.plan_code_snapshot,''),e.code) AS plan_code,
               c.email,c.display_name,u.username AS portal_username
          FROM effective_customer_entitlements e
          JOIN subscriptions s ON s.id=e.subscription_id
          JOIN customers c ON c.id=e.customer_id
          LEFT JOIN app_users u ON u.id=c.user_id
         WHERE COALESCE(NULLIF(e.service_type_snapshot,''),e.service_type) IN ('jellyfin','emby','bundle')
           AND COALESCE(e.price_minor_snapshot,e.price_minor,0)>0
           AND COALESCE(e.is_free_tier,FALSE)=FALSE
         ORDER BY c.email,e.customer_id
    `);
    return result.rows;
}

async function identityContext(premiumRows) {
    const [providerIdentities, mappings, existing] = await Promise.all([
        financialState.providerIdentityRows(['stripe','paypal']),
        query(`SELECT provider,external_id,plan_id,active FROM plan_provider_prices WHERE provider IN ('stripe','paypal') AND checkout_mode='subscription' AND external_id IS NOT NULL`),
        query(`SELECT id,customer_id,source,provider_subscription_id,billing_mode FROM subscriptions WHERE source IN ('stripe','paypal') AND provider_subscription_id IS NOT NULL`)
    ]);
    const providerIdentityToCustomers = new Map();
    const addIdentity = row => {
        if (!row.provider_customer_id) return;
        const key = `${row.provider}:${row.provider_customer_id}`;
        if (!providerIdentityToCustomers.has(key)) providerIdentityToCustomers.set(key, new Set());
        providerIdentityToCustomers.get(key).add(String(row.customer_id));
    };
    providerIdentities.forEach(addIdentity);

    const emailToCustomers = new Map();
    for (const row of premiumRows) {
        const key = emailKey(row.email);
        if (!key) continue;
        if (!emailToCustomers.has(key)) emailToCustomers.set(key, new Set());
        emailToCustomers.get(key).add(String(row.customer_id));
    }

    const externalToPlans = new Map();
    for (const row of mappings.rows) {
        const key = `${row.provider}:${row.external_id}`;
        if (!externalToPlans.has(key)) externalToPlans.set(key, new Set());
        externalToPlans.get(key).add(String(row.plan_id));
    }
    const providerSubscriptionOwners = new Map();
    for (const row of existing.rows) {
        const provider=String(row.source||'').trim().toLowerCase();
        const providerSubscriptionId=String(row.provider_subscription_id||'').trim();
        if (!billingMode.validRecurringProviderId(provider,providerSubscriptionId)) continue;
        // A malformed local contract (including a whitespace-corrupted ID or
        // wrong billing_mode) is not a healthy link, but a recognizable remote
        // subscription ID still represents an ownership claim. Preserve every
        // historical owner instead of letting Map overwrite order choose one.
        const key=`${provider}:${providerSubscriptionId}`;
        if(!providerSubscriptionOwners.has(key))providerSubscriptionOwners.set(key,{subscriptionIds:new Set(),customerIds:new Set()});
        const owners=providerSubscriptionOwners.get(key);
        owners.subscriptionIds.add(String(row.id));
        owners.customerIds.add(String(row.customer_id));
    }
    return { providerIdentityToCustomers, emailToCustomers, externalToPlans, providerSubscriptionOwners };
}

function mappedPlans(remote, context) {
    const plans = new Set();
    for (const external of remote.externalPlanIds || []) {
        const found = context.externalToPlans.get(`${remote.provider}:${external}`);
        for (const id of found || []) plans.add(id);
    }
    return plans;
}
function customerEvidence(remote, local, context) {
    const reasons = [];
    if (remote.providerCustomerId) {
        const mapped = context.providerIdentityToCustomers.get(`${remote.provider}:${remote.providerCustomerId}`);
        if (mapped?.size) {
            if (remote.provider === 'stripe') {
                if (mapped.size === 1 && mapped.has(String(local.customer_id))) return ['provider customer ID'];
                return [];
            }
            // A PayPal payer ID identifies a funding account, not a unique
            // CAPTAiNFiN customer. It is useful when it currently maps only to
            // this customer, but once shared it must fall through to stronger
            // customer-specific evidence such as a unique provider email.
            if (mapped.size === 1 && mapped.has(String(local.customer_id))) return ['provider customer ID'];
        } else if (clean(local.provider_customer_id)) {
            if (remote.provider === 'stripe') {
                return clean(local.provider_customer_id) === remote.providerCustomerId ? ['subscription customer ID'] : [];
            }
            if (clean(local.provider_customer_id) === remote.providerCustomerId) reasons.push('subscription payer ID');
        }
    }
    const remoteEmail = emailKey(remote.email), localEmail = emailKey(local.email);
    if (remoteEmail && localEmail && remoteEmail === localEmail) {
        const owners = context.emailToCustomers.get(remoteEmail);
        if (owners?.size === 1 && owners.has(String(local.customer_id))) reasons.push('unique customer email');
    }
    return reasons;
}

function matchPremiumRows(premiumRows, remotes, context) {
    const current = remotes.filter(currentRemote);
    const rows = [];
    for (const local of premiumRows) {
        if (localRecurring(local)) {
            rows.push({ local, state: 'linked', candidates: [], match: null, reason: 'Already linked to a recurring provider subscription.' });
            continue;
        }
        if (endingWithoutRenewal(local)) {
            rows.push({ local, state: 'ending', candidates: [], match: null, reason: 'Paid access is intentionally fixed to the current paid-through date; no recurring provider link is required.' });
            continue;
        }
        const candidateDetails = [];
        for (const remote of current) {
            const planMatch = mappedPlans(remote, context).has(String(local.plan_id));
            const customerReasons = customerEvidence(remote, local, context);
            const owner = context.providerSubscriptionOwners.get(`${remote.provider}:${remote.id}`);
            const conflict = Boolean(owner && [...owner.subscriptionIds].some(id=>id!==String(local.subscription_id)));
            if (planMatch && customerReasons.length) candidateDetails.push({ remote, customerReasons, conflict, owner });
        }
        const nonConflicting = candidateDetails.filter(item => !item.conflict);
        if (nonConflicting.length === 1) {
            rows.push({ local, state: 'safe', candidates: candidateDetails, match: nonConflicting[0].remote, reason: `Exact plan plus ${nonConflicting[0].customerReasons.join(' + ')}.` });
        } else if (nonConflicting.length > 1) {
            rows.push({ local, state: 'ambiguous', candidates: candidateDetails, match: null, reason: `${nonConflicting.length} current provider subscriptions match this premium user.` });
        } else if (candidateDetails.some(item => item.conflict)) {
            rows.push({ local, state: 'conflict', candidates: candidateDetails, match: null, reason: 'A matching provider subscription is already attached to another local subscription.' });
        } else {
            const sameCustomer = current.filter(remote => customerEvidence(remote, local, context).length);
            const samePlan = current.filter(remote => mappedPlans(remote, context).has(String(local.plan_id)));
            const reason = sameCustomer.length ? 'Provider customer matched, but no current subscription maps to this local plan.' : samePlan.length ? 'Plan matched, but provider customer identity did not resolve uniquely to this user.' : 'No current provider subscription matched both this premium user and plan.';
            rows.push({ local, state: 'unresolved', candidates: [], match: null, reason });
        }
    }
    return rows;
}

function stripeNeedsEmail(normalized, context) {
    if (!currentRemote(normalized) || !normalized.providerCustomerId) return false;
    if (!(normalized.externalPlanIds || []).some(id => context.externalToPlans.has(`stripe:${id}`))) return false;
    const known = context.providerIdentityToCustomers.get(`stripe:${normalized.providerCustomerId}`);
    return !known?.size;
}
async function stripeRemoteSubscriptions(context) {
    const cfg = await providerSettings.getRaw('stripe');
    const key = cfg.restrictedKey || cfg.apiKey || '';
    if (!key) return { remotes: [], warnings: ['Stripe credentials are not configured.'] };
    const stripe = new Stripe(key, { apiVersion: '2026-06-24.dahlia', appInfo: { name: 'CAPTAiNFiN', version: '1.0.0' }, maxNetworkRetries: 2, timeout: 20000 });
    const remotes = [], warnings = [];
    let cursor = null, pages = 0, emailEnrichmentFailures = 0;
    try {
        while (true) {
            if (++pages > MAX_PROVIDER_PAGES) throw new Error('Stripe subscription discovery exceeded the safety page limit.');
            const page = await stripe.subscriptions.list({ status: 'all', limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
            for (const sub of page.data || []) {
                let normalized = normalizeStripeSubscription(sub);
                if (stripeNeedsEmail(normalized, context)) {
                    try {
                        const customer = await stripe.customers.retrieve(normalized.providerCustomerId);
                        if (!customer?.deleted) normalized = normalizeStripeSubscription(sub, customer);
                    } catch { emailEnrichmentFailures += 1; }
                }
                if (normalized.id) remotes.push(normalized);
                if (remotes.length > MAX_REMOTE_SUBSCRIPTIONS) throw new Error(`More than ${MAX_REMOTE_SUBSCRIPTIONS} Stripe subscriptions were found; narrow the account before discovery.`);
            }
            if (!page.has_more || !(page.data || []).length) break;
            cursor = page.data[page.data.length - 1].id;
        }
    } catch (error) {
        if (Number(error?.statusCode) === 403) warnings.push('Stripe discovery needs Subscriptions: Read permission on the configured restricted key.');
        else warnings.push(`Stripe discovery failed: ${clean(error?.message || error, 300)}`);
    }
    if (emailEnrichmentFailures) warnings.push(`${emailEnrichmentFailures} Stripe customer email lookup${emailEnrichmentFailures === 1 ? '' : 's'} could not be read. Provider-customer-ID matches are unaffected.`);
    return { remotes, warnings };
}

function paypalHost(cfg) { return cfg.environment === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com'; }
async function paypalToken(cfg) {
    if (!cfg.clientId || !cfg.clientSecret) throw new Error('PayPal client ID and secret are not configured.');
    const { response, data: body } = await providerHttp.fetchJson('paypal', `${paypalHost(cfg)}/v1/oauth2/token`, {
        method: 'POST',
        headers: { Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials'
    });
    if (!response.ok || !body?.access_token) throw new Error(`PayPal OAuth failed: ${body?.error_description || response.status}`);
    return body.access_token;
}
// Every call has a deadline, so one stalled PayPal response can no longer hang the whole scan. A full page of 500 transactions
// is far larger and slower than an ordinary API answer, hence the wider limits.
async function paypalJson(cfg, token, path) {
    const { response, data } = await providerHttp.fetchJson('paypal', `${paypalHost(cfg)}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'PayPal-Enforce-ISO8601-Format': 'true' } }, PAYPAL_SCAN_LIMITS);
    const body = data || {};
    if (!response.ok) throw Object.assign(new Error(body.message || body.name || `PayPal HTTP ${response.status}`), { statusCode: response.status });
    return body;
}
function paypalWindows(start, end) {
    const windows = [];
    let cursor = start.getTime();
    while (cursor < end.getTime()) {
        const next = Math.min(cursor + 31 * DAY_MS, end.getTime());
        windows.push({ start: new Date(cursor), end: new Date(next - 1) });
        cursor = next;
    }
    return windows;
}
async function storedPayPalSubscriptionRefs() {
    return financialState.paypalSubscriptionReferences();
}
async function discoverPayPalRefs(cfg, token, refs, warnings) {
    const end = new Date();
    const start = new Date(end.getTime() - PAYPAL_DISCOVERY_DAYS * DAY_MS);
    let pages = 0;
    for (const transactionType of PAYPAL_TRANSACTION_TYPES) {
        for (const window of paypalWindows(start, end)) {
            let page = 1;
            while (true) {
                if (++pages > MAX_PROVIDER_PAGES) throw new Error('PayPal subscription discovery exceeded the safety page limit.');
                const params = new URLSearchParams({
                    start_date: window.start.toISOString(), end_date: window.end.toISOString(), fields: 'all',
                    transaction_type: transactionType, transaction_status: 'S', balance_affecting_records_only: 'Y',
                    page_size: '500', page: String(page)
                });
                let body;
                try { body = await paypalJson(cfg, token, `/v1/reporting/transactions?${params.toString()}`); }
                catch (error) {
                    if (Number(error.statusCode) === 403) {
                        warnings.push('PayPal discovery could not scan historical subscription payments because Transaction Search reporting access is unavailable; imported SUB references will still be used.');
                        return;
                    }
                    throw error;
                }
                for (const detail of body.transaction_details || []) {
                    const info = detail.transaction_info || {};
                    if (String(info.paypal_reference_id_type || '').toUpperCase() === 'SUB' && /^I-/i.test(String(info.paypal_reference_id || ''))) refs.add(clean(info.paypal_reference_id, 255));
                }
                if (page >= Math.max(1, Number(body.total_pages || 1)) || !(body.transaction_details || []).length) break;
                page += 1;
            }
        }
    }
}
async function paypalRemoteSubscriptions() {
    const cfg = await providerSettings.getRaw('paypal');
    if (!cfg.clientId || !cfg.clientSecret) return { remotes: [], warnings: ['PayPal credentials are not configured.'] };
    const warnings = cfg.environment === 'live' ? [] : ['PayPal is configured for Sandbox; discovery is scanning Sandbox subscriptions only.'];
    const remotes = [];
    try {
        const token = await paypalToken(cfg);
        const refs = await storedPayPalSubscriptionRefs();
        try { await discoverPayPalRefs(cfg, token, refs, warnings); }
        catch (error) { warnings.push(`PayPal subscription-reference discovery failed: ${clean(error?.message || error, 300)}`); }
        for (const id of refs) {
            if (remotes.length >= MAX_REMOTE_SUBSCRIPTIONS) { warnings.push(`PayPal discovery stopped after ${MAX_REMOTE_SUBSCRIPTIONS} subscription IDs.`); break; }
            try {
                const sub = await paypalJson(cfg, token, `/v1/billing/subscriptions/${encodeURIComponent(id)}?fields=plan`);
                const normalized = normalizePayPalSubscription(sub);
                if (normalized.id) remotes.push(normalized);
            } catch (error) {
                if (![404, 422].includes(Number(error.statusCode))) warnings.push(`PayPal subscription ${id} could not be verified: ${clean(error.message, 180)}`);
            }
        }
    } catch (error) {
        warnings.push(`PayPal discovery failed: ${clean(error?.message || error, 300)}`);
    }
    return { remotes, warnings };
}

function summarizeMatches(rows, remotes, warnings) {
    const counts = { premium: rows.length, linked: 0, ending: 0, safe: 0, ambiguous: 0, conflict: 0, unresolved: 0 };
    for (const row of rows) counts[row.state] = (counts[row.state] || 0) + 1;
    return { rows, remotes, warnings, counts, currentRemote: remotes.filter(currentRemote).length };
}
async function preview() {
    const premium = await premiumEntitlements();
    const context = await identityContext(premium);
    const [stripe, paypal] = await Promise.all([stripeRemoteSubscriptions(context), paypalRemoteSubscriptions()]);
    const remotes = [...stripe.remotes, ...paypal.remotes];
    return summarizeMatches(matchPremiumRows(premium, remotes, context), remotes, [...stripe.warnings, ...paypal.warnings]);
}
async function coverageStats() {
    const result = await query(`
        WITH premium AS (
            SELECT e.source,e.provider_subscription_id,e.cancel_at_period_end,
                   s.billing_mode,s.commercial_snapshot
              FROM effective_customer_entitlements e
              JOIN subscriptions s ON s.id=e.subscription_id
             WHERE COALESCE(NULLIF(e.service_type_snapshot,''),e.service_type) IN ('jellyfin','emby','bundle')
               AND COALESCE(e.price_minor_snapshot,e.price_minor,0)>0
               AND COALESCE(e.is_free_tier,FALSE)=FALSE
        ),
        classified AS (
            SELECT *,
                   (
                       LOWER(BTRIM(COALESCE(billing_mode,'')))='subscription'
                       AND LOWER(BTRIM(COALESCE(source,''))) IN ('stripe','paypal')
                   ) AS provider_recurring,
                   (
                       LOWER(BTRIM(COALESCE(billing_mode,'')))='subscription'
                       AND (
                           (LOWER(BTRIM(COALESCE(source,'')))='stripe'
                            AND provider_subscription_id IS NOT DISTINCT FROM BTRIM(provider_subscription_id)
                            AND BTRIM(COALESCE(provider_subscription_id,'')) ~* '^sub_')
                           OR
                           (LOWER(BTRIM(COALESCE(source,'')))='paypal'
                            AND provider_subscription_id IS NOT DISTINCT FROM BTRIM(provider_subscription_id)
                            AND BTRIM(COALESCE(provider_subscription_id,'')) ~* '^I-')
                       )
                   ) AS linked,
                   (
                       COALESCE(commercial_snapshot->>'kind','')='legacy_import'
                       OR COALESCE(commercial_snapshot->'migrated'='true'::jsonb,FALSE)
                   ) AS legacy_import,
                   LOWER(BTRIM(COALESCE(commercial_snapshot->>'providerLinkDisposition','')))='ending' AS ending_disposition
              FROM premium
        ),
        final AS (
            SELECT *,
                   (
                       NOT linked
                       AND NOT provider_recurring
                       AND (
                           LOWER(BTRIM(COALESCE(billing_mode,'')))='payment'
                           OR (
                               (
                                 LOWER(BTRIM(COALESCE(billing_mode,'')))='manual'
                                 OR (
                                   BTRIM(COALESCE(billing_mode,''))=''
                                   AND LOWER(BTRIM(COALESCE(source,''))) IN('manual','admin_grant')
                                   AND NULLIF(BTRIM(COALESCE(provider_subscription_id,'')),'') IS NULL
                                 )
                               )
                               AND NOT legacy_import
                           )
                           OR (
                               COALESCE(cancel_at_period_end,FALSE)=TRUE
                               AND ending_disposition
                           )
                       )
                   ) AS ending
              FROM classified
        )
        SELECT COUNT(*)::int AS premium,
               COUNT(*) FILTER(WHERE linked)::int AS linked,
               COUNT(*) FILTER(WHERE ending)::int AS ending,
               COUNT(*) FILTER(WHERE NOT linked AND NOT ending)::int AS missing
          FROM final
    `);
    const row = result.rows[0] || {};
    return {
        premium: Number(row.premium || 0),
        linked: Number(row.linked || 0),
        ending: Number(row.ending || 0),
        missing: Number(row.missing || 0)
    };
}

async function linkOne(item, actorUserId) {
    const remote = item.match;
    if (!remote || item.state !== 'safe' || !currentRemote(remote)) throw new Error('Only current, unambiguous provider matches can be linked automatically.');
    return lifecycle.attachDiscoveredProviderSubscription({
        subscriptionId: item.local.subscription_id,
        provider: remote.provider,
        providerCustomerId: remote.providerCustomerId,
        providerSubscriptionId: remote.id,
        providerStatus: remote.status,
        periodEnd: remote.periodEnd,
        cancelAtPeriodEnd: remote.cancelAtPeriodEnd,
        externalPlanIds: remote.externalPlanIds,
        actorUserId,
        matchReason: item.reason
    });
}
async function apply(actorUserId) {
    const result = await preview();
    const summary = { premium: result.counts.premium, linkedBefore: result.counts.linked, ending: result.counts.ending, safeFound: result.counts.safe, linked: 0, failed: 0, unresolved: result.counts.ambiguous + result.counts.conflict + result.counts.unresolved, failures: [], warnings: result.warnings };
    for (const item of result.rows.filter(row => row.state === 'safe')) {
        try { const linked = await linkOne(item, actorUserId); if (!linked.already) summary.linked += 1; }
        catch (error) { summary.failed += 1; summary.failures.push({ customerId: item.local.customer_id, error: clean(error?.message || error, 300) }); }
    }
    await query(`INSERT INTO audit_log(actor_user_id,action,entity_type,entity_id,metadata) VALUES($1,'admin.billing.subscription_discovery.run','billing','premium-subscription-discovery',$2::jsonb)`, [actorUserId, JSON.stringify(summary)]);
    return summary;
}

module.exports = {
    paypalJson,
    MAX_REMOTE_SUBSCRIPTIONS,
    PAYPAL_DISCOVERY_DAYS,
    PAYPAL_TRANSACTION_TYPES,
    recurringId,
    localRecurring,
    endingWithoutRenewal,
    needsProviderLink,
    currentRemote,
    normalizeStripeSubscription,
    normalizePayPalSubscription,
    matchPremiumRows,
    preview,
    apply,
    coverageStats,
    premiumEntitlements
};
