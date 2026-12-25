'use strict';

const express = require('express');
const core = require('./router-core');
const { query } = require('../db');
const placement = require('../jellyfin/placement');
const lifecycle = require('../payments/lifecycle');
const freeClaimProvisioning = require('../jellyfin/free-claim-provisioning');
const publicAbuseProtection = require('../security/public-abuse-protection');
const routeRateLimit = require('../security/route-rate-limit');
const publicError = require('./public-error');
const TRIAL_CLAIM_SAFE = [
    'This trial is not available.', 'This trial has already been used.', 'Trial access must use a primary plan, not an add-on.',
    /^A .+ trial has already been used on this account\.$/,
    /^.+ trials are only available before the first paid subscription for that service\.$/,
    /^You already have active .+ access\. Change or cancel that service before starting another overlapping trial\.$/,
    'Choose a server location before continuing.',
    'That server location is no longer available. Choose another location.'
];
// Not failures: the access exists but has not been verified yet.
const PENDING_ACTIVATION_CODES = new Set(['TRIAL_ACTIVATION_PENDING', 'FREE_CLAIM_ACTIVATION_PENDING']);
const freeWaitlist = require('../entitlements/free-waitlist');
const { createPublicHelpRouter } = require('./public-help');
const { createPublicPagesRouter } = require('./public-pages');
const { createAdminAutomationRouter } = require('./admin-automation');
const { createAdminSearchRouter } = require('./admin-search');
const { createAdminEventsRouter } = require('./admin-events');
const { createAdminCommerceRouter } = require('./admin-commerce');
const { createAdminPaymentReconciliationRouter } = require('./admin-payment-reconciliation');
const { createAdminStremioRouter } = require('./admin-stremio');
const { createAdminStremioSourcesRouter } = require('./admin-stremio-sources');
const { createAdminPlanDeliveryRouter } = require('./admin-plan-delivery');
const { createAdminFleetOperationsRouter } = require('./admin-fleet-operations');
const { createAdminPersonalNotificationPreferencesRouter } = require('./admin-personal-notification-preferences-v2');
const { createAdminPersonalNotificationTestsRouter } = require('./admin-personal-notification-tests');
const { createAdminProfileAccountRouter } = require('./admin-profile-account');
const { createAdminAbuseProtectionRouter } = require('./admin-abuse-protection');
const { createAdminOperatorStateRouter } = require('./admin-operator-state');
const { createAdminDashboardLayoutRouter } = require('./admin-dashboard-layout');
const { createAdminServersDashboardRouter } = require('./admin-servers-dashboard');
const { createAdminJellyfinLifecycleRouter } = require('./admin-jellyfin-lifecycle');
const { createAdminCustomerJellyfinPasswordRouter } = require('./admin-customer-jellyfin-password');
const { createAdminPortalCredentialRecoveryRouter } = require('./admin-portal-credential-recovery');
const { createAdminDocsRouter } = require('./admin-docs');
const { createAccountActivationRouter } = require('./account-activation-router');
const { createCustomerPublicAuthRouter } = require('./customer-public-auth');
const { createCustomerLoginRouter } = require('./customer-login');
const { createCustomerHistoryRouter } = require('./customer-history');
const { createCustomerActivityRouter } = require('./customer-activity');
const { createPortalCredentialConfirmationRouter } = require('./portal-credential-confirmation');
const { createCustomerSecurityRouter } = require('./customer-security');
const { createCustomerStremioRouter, issueCustomerInstallation } = require('./customer-stremio');
const { createCustomerAffiliateRouter } = require('./customer-affiliate');
const { createCustomerLibrarySelectionRouter } = require('./customer-library-selection');
const { createCustomerJellyfinRouter } = require('./customer-jellyfin');
const { createCustomerDashboardRouter } = require('./customer-dashboard');
const { createCustomerSupportRouter } = require('./customer-support');
const { createCustomerDocsRouter } = require('./customer-docs');
const { createCustomerCommunicationsRouter, createMessagingBotWebhookRouter } = require('./customer-communications');
const { createCustomerPaymentReturnRouter, mutationGuard } = require('./customer-payment-return');

const trialFreeLimit = routeRateLimit.middleware({ scope: 'customer-trial-free', max: 12, windowSeconds: 300 });
let fleetStarted = false;

function ensureFleetSnapshot() {
    if (!fleetStarted) {
        fleetStarted = true;
        placement.startFleetSnapshotRefresh();
    }
}

function requireCustomer(req, res, next) {
    return req.session?.customerId && req.session?.customerUserId
        ? next()
        : res.redirect('/account/login?next=' + encodeURIComponent(req.originalUrl || '/account'));
}

async function autoCreateStremioTrialInstallation(customerId, customerUserId, subscription) {
    const plan = await query('SELECT service_type FROM plans WHERE id=$1 LIMIT 1', [subscription?.plan_id]);
    const serviceType = String(plan.rows[0]?.service_type || 'jellyfin').toLowerCase();
    if (!['stremio', 'bundle'].includes(serviceType)) return null;
    return issueCustomerInstallation(customerId, { actorUserId: customerUserId });
}

function createRouter() {
    ensureFleetSnapshot();
    const router = express.Router();

    router.use(publicAbuseProtection.middleware);
    router.use(createMessagingBotWebhookRouter());
    router.use(createPublicPagesRouter());
    router.use(createPublicHelpRouter());
    router.use(createAccountActivationRouter());
    router.use(createCustomerPublicAuthRouter());
    router.use(createCustomerLoginRouter());
    router.use(createPortalCredentialConfirmationRouter());
    router.use(createCustomerSecurityRouter());
    router.use(createCustomerCommunicationsRouter());
    router.use(createCustomerStremioRouter());
    router.use(createCustomerAffiliateRouter());
    router.use(createCustomerLibrarySelectionRouter());
    router.use(createCustomerJellyfinRouter());
    router.use(createCustomerDashboardRouter());
    router.use(createCustomerSupportRouter());
    router.use(createCustomerDocsRouter());
    router.use(createAdminOperatorStateRouter());
    router.use(createAdminDashboardLayoutRouter());
    router.use(createAdminServersDashboardRouter());
    router.use(createAdminJellyfinLifecycleRouter());
    router.use(createAdminCustomerJellyfinPasswordRouter());
    router.use(createAdminPortalCredentialRecoveryRouter());
    router.use(createAdminDocsRouter());
    router.use(createAdminAutomationRouter());
    router.use(createAdminSearchRouter());
    router.use(createAdminEventsRouter());
    router.get('/admin/configuration-health', (req, res) => res.redirect(302, '/admin/setup'));
    router.use(createAdminPaymentReconciliationRouter());
    router.use(createAdminCommerceRouter());
    router.use(createAdminStremioSourcesRouter());
    router.use(createAdminStremioRouter());
    router.use(createAdminPlanDeliveryRouter());
    router.use(createAdminFleetOperationsRouter());
    router.use(createAdminProfileAccountRouter());
    router.use(createAdminPersonalNotificationTestsRouter());
    router.use(createAdminPersonalNotificationPreferencesRouter());
    router.use(createAdminAbuseProtectionRouter());
    router.use(createCustomerActivityRouter());
    router.use(createCustomerHistoryRouter());
    router.use(createCustomerPaymentReturnRouter());

    router.post('/account/trial/start', trialFreeLimit, requireCustomer, mutationGuard, async (req, res) => {
        try {
            const subscription = await lifecycle.startFreeTrial(req.session.customerId, req.body.planCode || null, { mediaLocation: req.body.mediaLocation || null });
            try {
                const stremioSetup = await autoCreateStremioTrialInstallation(req.session.customerId, req.session.customerUserId, subscription);
                if (stremioSetup) {
                    const message = stremioSetup.provisioned
                        ? 'Your Stremio trial is active and your private installation link is ready below. Follow the Stremio setup steps to install it.'
                        : 'Your Stremio trial is active and your private installation link is ready below. Automatic playback setup is still finishing, so follow the setup steps now and retry later if playback is not ready yet.';
                    return res.redirect('/account?welcome=1&message=' + encodeURIComponent(message) + '#stremio-access');
                }
            } catch (stremioError) {
                console.warn('Automatic Stremio trial installation setup failed:', { customerId: req.session.customerId, error: stremioError.message });
                return res.redirect('/account?welcome=1&error=' + encodeURIComponent('Your Stremio trial is active, but the installation link could not be created automatically. Use the Stremio setup action below to retry.') + '#stremio-access');
            }
            const trialType=String(subscription?.effective_service_type||'').toLowerCase();
            const message=['jellyfin','bundle'].includes(trialType)
                ? 'Your trial is active and your Jellyfin account is ready.'
                : 'Your trial is active.';
            return res.redirect('/account?welcome=1&message=' + encodeURIComponent(message));
        } catch (error) {
            const { message } = publicError.present(error, { context: 'Free trial start failed', fallback: 'Your trial could not be started.', safe: TRIAL_CLAIM_SAFE });
            const notice = PENDING_ACTIVATION_CODES.has(error?.code) ? 'message' : 'error';
            return res.redirect(`/account?${notice}=` + encodeURIComponent(message));
        }
    });

    router.post('/account/claim-free/:planCode', trialFreeLimit, requireCustomer, mutationGuard, async (req, res) => {
        try {
            await lifecycle.claimFreePlan(req.session.customerId, req.params.planCode, { mediaLocation: req.body.mediaLocation || null });
            const provisioning=await freeClaimProvisioning.ensureFreeClaimProvisioned(req.session.customerId);
            if(!provisioning.ready)throw provisioning.error||new Error('Free Access did not create an enabled Free Server account.');
            return res.redirect('/account?welcome=1&message=' + encodeURIComponent('Free Access claimed. Your Jellyfin account is ready.'));
        } catch (error) {
            const { message } = publicError.present(error, { context: 'Free plan claim failed', fallback: 'Free Access could not be claimed.', safe: TRIAL_CLAIM_SAFE });
            const notice = PENDING_ACTIVATION_CODES.has(error?.code) ? 'message' : 'error';
            return res.redirect(`/account?${notice}=` + encodeURIComponent(message));
        }
    });

    // Waiting list for a Free Server place. Joining when a place is already open simply takes it on the next automatic pass.
    router.post('/account/free-waitlist/:action(join|leave)', trialFreeLimit, requireCustomer, mutationGuard, async (req, res) => {
        try {
            if (req.params.action === 'leave') {
                await freeWaitlist.close(req.session.customerId, 'left');
                return res.redirect('/account?message=' + encodeURIComponent('You have left the waiting list.') + '#plans');
            }
            const state = await freeWaitlist.join(req.session.customerId);
            return res.redirect('/account?message=' + encodeURIComponent(`You are number ${state.position} on the Free Server waiting list. We will email you when your place is ready.`) + '#plans');
        } catch (error) {
            const { message } = publicError.present(error, { context: 'Free Server waiting list failed', fallback: 'The waiting list could not be updated. Please try again.' });
            return res.redirect('/account?error=' + encodeURIComponent(message) + '#plans');
        }
    });

    return router;
}

module.exports = { ...core, createRouter, ensureFleetSnapshot, TRIAL_CLAIM_SAFE };
