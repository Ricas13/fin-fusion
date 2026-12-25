'use strict';

const buildInfo = require('../build-info');
const providerHttp = require('./provider-http');

// Every Stripe answer has the shape of this version, so all callers must use the same one.
const API_VERSION = '2026-06-24.dahlia';
const PAGE_LIMIT = 100;
// A renewal can be collected days after its invoice was issued, so the invoice list starts earlier than the payments it explains.
const INVOICE_LEAD_SECONDS = 30 * 24 * 60 * 60;

function createClient(key, options = {}) {
    const Stripe = require('stripe');
    return new Stripe(key, {
        apiVersion: API_VERSION,
        appInfo: buildInfo.providerAppInfo(),
        timeout: providerHttp.timeoutMs('stripe'),
        ...options
    });
}

function objectId(value) { return typeof value === 'string' ? value : value?.id || null; }
function invoiceSubscriptionId(invoice) {
    return objectId(invoice?.subscription) || objectId(invoice?.parent?.subscription_details?.subscription);
}

// Stripe stopped sending `charge.invoice` in its 2025-03-31 version: a payment is now tied to its invoice by an InvoicePayment.
// Webhooks still arrive in whichever version their endpoint was created with, so the old field is used when it is there.
// Returns the full invoice, or null for a payment that never had one (one-time purchases).
async function invoiceForCharge(stripe, charge) {
    const known = charge?.invoice || null;
    if (known && typeof known === 'object') return known;
    if (known) return stripe.invoices.retrieve(known);
    const paymentIntentId = objectId(charge?.payment_intent);
    if (!paymentIntentId) return null;
    const payments = await stripe.invoicePayments.list({
        payment: { type: 'payment_intent', payment_intent: paymentIntentId },
        limit: 1,
        expand: ['data.invoice']
    });
    const invoice = payments?.data?.[0]?.invoice || null;
    return invoice && typeof invoice === 'object' ? invoice : invoice ? stripe.invoices.retrieve(invoice) : null;
}

// The same answer for a whole page of payments at once: a map of payment intent id to invoice, read a hundred at a time.
async function invoicesByPaymentIntent(stripe, sinceSeconds, { maxPages = PAGE_LIMIT } = {}) {
    const invoices = new Map();
    let startingAfter = null;
    for (let page = 0; page < maxPages; page += 1) {
        const response = await stripe.invoicePayments.list({
            limit: 100,
            created: { gte: Math.max(0, Math.floor(sinceSeconds) - INVOICE_LEAD_SECONDS) },
            expand: ['data.invoice'],
            ...(startingAfter ? { starting_after: startingAfter } : {})
        });
        const rows = response?.data || [];
        for (const row of rows) {
            const paymentIntentId = objectId(row?.payment?.payment_intent);
            if (paymentIntentId && row.invoice) invoices.set(paymentIntentId, row.invoice);
        }
        const last = rows[rows.length - 1];
        if (!response?.has_more || !last?.id) break;
        startingAfter = last.id;
    }
    return invoices;
}

function withInvoice(charge, invoices) {
    if (!charge || charge.invoice) return charge;
    const invoice = invoices?.get(objectId(charge.payment_intent)) || null;
    return invoice ? { ...charge, invoice } : charge;
}

module.exports = { API_VERSION, createClient, objectId, invoiceSubscriptionId, invoiceForCharge, invoicesByPaymentIntent, withInvoice };
