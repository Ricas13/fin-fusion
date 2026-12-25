'use strict';

// A POST form with rel="noreferrer" makes browsers send "Origin: null", which the origin guard in
// src/application.js rejects ("Invalid origin"). Keep rel="noopener" alone on POST forms.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return files(full);
        return /\.(ejs|js)$/.test(entry.name) ? [full] : [];
    });
}

const offenders = [];
for (const root of ['views', 'src']) {
    for (const file of files(path.join(__dirname, '..', root))) {
        const text = fs.readFileSync(file, 'utf8');
        for (const match of text.matchAll(/<form\b[^>]*>/gi)) {
            const tag = match[0];
            if (/method\s*=\s*["']?post/i.test(tag) && /noreferrer/i.test(tag)) offenders.push(`${path.relative(path.join(__dirname, '..'), file)}: ${tag.slice(0, 120)}`);
        }
    }
}
assert.deepStrictEqual(offenders, [], `POST forms must not use rel="noreferrer" (browsers send Origin: null):\n${offenders.join('\n')}`);

const guard = fs.readFileSync(path.join(__dirname, '../src/application.js'), 'utf8');
assert.ok(/new URL\(origin\)\.host !== host/.test(guard), 'origin guard expected to stay strict');
console.log('POST form origin contract passed');
