'use strict';

const { errorPage } = require('./error-page');

// Some requests can never be answered: an id that is not an id, a page number beyond any list, or broken characters. That is a
// mistyped or damaged address, not a fault of the shop, so the visitor is told so instead of "something went wrong on our end".
// These are PostgreSQL's codes for a value it cannot read.
const UNREADABLE_VALUE = new Set(['22P02', '22003', '22021', '22007', '22008', '2201W', '2201X']);

function answer(req, res) {
  const looking = ['GET', 'HEAD'].includes(req.method), status = looking ? 404 : 400;
  const title = looking ? 'We could not find that page' : 'We could not read that request';
  const line = looking ? 'The address is incomplete or no longer exists.' : 'Nothing was changed. Go back, check what you entered and try again.';
  res.status(status);
  if (req.accepts(['html', 'json']) !== 'html') return res.json({ error: `${title}.` });
  return res.send(errorPage({ title, lines: [line], isAdmin: String(req.originalUrl || '').startsWith('/admin') }));
}

function refuseBrokenAddress(req, res, next) {
  if (/%00/.test(req.originalUrl)) return answer(req, res);
  try { decodeURIComponent(req.path); } catch (_) { return answer(req, res); }
  return next();
}

// Goes in front of every error handler that would otherwise report a fault.
function handleUnreadableValue(error, req, res, next) {
  if (!UNREADABLE_VALUE.has(String(error?.code || '')) || res.headersSent) return next(error);
  console.warn('Request with an unreadable value:', { requestId: req.requestId || null, method: req.method, route: req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : null, error: error.message });
  return answer(req, res);
}

module.exports = { refuseBrokenAddress, handleUnreadableValue };
