'use strict';

// A complete page of its own: whatever went wrong may also have broken the normal layout.
function errorPage({ title, lines = [], isAdmin = false, requestId = null }) {
  const reference = requestId ? `<p class="ref">Reference: <code>${requestId}</code></p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>${title}</title><style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c1117;color:#edf2f7;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    main{max-width:440px;margin:24px;padding:28px;border:1px solid #29323d;border-radius:14px;background:#141a21;text-align:center}
    h1{margin:0 0 10px;font-size:20px}
    p{margin:0 0 8px;color:#8d99aa;font-size:14px;line-height:1.5}
    .ref{margin-top:16px;font-size:12px}
    .ref code{color:#c3cbd6}
    a.button{display:inline-block;margin-top:18px;padding:10px 18px;border-radius:8px;background:#123d4d;border:1px solid #22657b;color:#eafaff;text-decoration:none;font-size:13px;font-weight:700}
  </style></head><body><main><h1>${title}</h1>${lines.map(line => `<p>${line}</p>`).join('')}${reference}<a class="button" href="${isAdmin ? '/admin' : '/account'}">${isAdmin ? 'Back to admin' : 'Back to your account'}</a></main></body></html>`;
}

module.exports = { errorPage };
