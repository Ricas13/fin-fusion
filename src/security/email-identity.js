'use strict';

// One mailbox can be written many ways: name+anything@host reaches the same inbox, and Gmail also ignores dots. A ban recorded
// against one spelling must hold for the others.
const GMAIL = new Set(['gmail.com', 'googlemail.com']);

function identity(value) {
    const email = String(value || '').trim().toLowerCase();
    const at = email.lastIndexOf('@');
    if (at < 1) return email;
    const domain = email.slice(at + 1);
    let local = email.slice(0, at);
    const base = local.split('+')[0];
    if (base) local = base;
    if (!GMAIL.has(domain)) return `${local}@${domain}`;
    return `${local.replace(/\./g, '') || local}@gmail.com`;
}

async function registrationBanned(email, db) {
    const wanted = identity(email);
    if (!wanted) return false;
    const domain = wanted.slice(wanted.lastIndexOf('@') + 1);
    // Bans are few; narrow by domain and compare the mailbox itself here, so there is one definition of "same mailbox".
    const result = await db(`SELECT normalized_email FROM customer_bans
        WHERE revoked_at IS NULL AND blocks_registration=TRUE AND normalized_email IS NOT NULL
          AND split_part(normalized_email,'@',2)=ANY($1::text[])`, [GMAIL.has(domain) ? [...GMAIL] : [domain]]);
    return result.rows.some(row => identity(row.normalized_email) === wanted);
}

module.exports = { identity, registrationBanned };
