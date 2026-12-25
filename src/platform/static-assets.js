'use strict';

const path = require('path');
const express = require('express');

// Stylesheets and scripts must always match the page that asks for them. Every page's links get the running release added to
// them, so an update is picked up at once and an unchanged file is still never downloaded twice.
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const ASSET_LINK = /((?:href|src)=(["']))(\/(?:css|js)\/[^"'?#\s]+\.(?:css|js))\2/g;
const VERSIONED = /\.(?:css|js)$/;

function versionLinks(html, version) {
    return html.replace(ASSET_LINK, (_match, start, quote, url) => `${start}${url}?v=${encodeURIComponent(version)}${quote}`);
}

function versionHtml(version) {
    return (_req, res, next) => {
        const send = res.send;
        res.send = function sendVersioned(body) {
            const type = String(res.get('Content-Type') || 'text/html');
            return send.call(this, typeof body === 'string' && type.includes('html') ? versionLinks(body, version) : body);
        };
        next();
    };
}

function serve({ version, production }) {
    return express.static(PUBLIC_DIR, {
        maxAge: production ? '1h' : 0,
        setHeaders(res, filename) {
            if (!VERSIONED.test(filename)) return;
            // Keep it for good only when this release was asked for by name. During an update an older container can be asked for a
            // newer release's file, and a plain link says nothing about its age; both are checked with the server each time.
            const exact = production && version !== 'dev' && res.req?.query?.v === version;
            res.setHeader('Cache-Control', exact ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
        }
    });
}

module.exports = { versionLinks, versionHtml, serve };
