'use strict';
/**
 * freeBooks — request size and rate limits (#339). In memory; a restart
 * resets them.
 *
 *   - JSON bodies: 1 MB, except actions that carry a file (a contentBase64
 *     parameter in the catalog): 50 MB, at most two such bodies at a time.
 *   - Rate: per caller (signed-in person, token email, else address) a
 *     generous budget for the API; a strict one for failed tokens and for
 *     first-run setup codes. Sign-in has its own brakes (signin.js).
 */
const express = require('express');
const { ACTIONS } = require('./action-catalog');

const MB = 1024 * 1024;
const FILE_ACTIONS = new Set(Object.entries(ACTIONS).filter(([, d]) => d.params && d.params.contentBase64).map(([k]) => k));
const small = express.json({ limit: '1mb' });
const big = express.json({ limit: '50mb' });
const BIG_AT_ONCE = 2;
let bigNow = 0;

const tooLarge = (res, msg) => res.status(413).json({ ok: false, error: { code: 'TOO_LARGE', message: msg } });

function parseError(res, err) {
  if (err.type === 'entity.too.large') return tooLarge(res, 'Request too large (1 MB at most; 50 MB for a file upload).');
  return res.status(400).json({ ok: false, error: { code: 'INVALID_INPUT', message: 'The request body is not valid JSON.' } });
}
function jsonBody(req, res, next) {
  const len = Number(req.get('content-length') || 0);
  if (len <= MB || !req.is('application/json')) return small(req, res, (err) => (err ? parseError(res, err) : next()));
  if (req.method !== 'POST' || (req.path !== '/api/action' && req.path !== '/api')) return tooLarge(res, 'Request too large (1 MB at most).');
  if (bigNow >= BIG_AT_ONCE) {
    res.setHeader('Retry-After', '5');
    return res.status(503).json({ ok: false, error: { code: 'BUSY', message: 'Another large upload is in progress; try again in a moment.' } });
  }
  bigNow++;
  let done = false;
  const release = () => { if (!done) { done = true; bigNow--; } };
  res.on('close', release); res.on('finish', release);
  big(req, res, (err) => {
    if (err) return parseError(res, err);
    if (!FILE_ACTIONS.has(req.body && req.body.action)) return tooLarge(res, 'Request too large: only file uploads may exceed 1 MB.');
    next();
  });
}

// ── Rate limits: fixed windows per key ──────────────────────────────────────
const windows = new Map();   // name:key → { start, n }
function hit(name, key, max, ms) {
  const k = name + ':' + key, now = Date.now();
  let w = windows.get(k);
  if (!w || now - w.start >= ms) { w = { start: now, n: 0 }; windows.set(k, w); }
  w.n++;
  if (windows.size > 50000) for (const [kk, ww] of windows) if (now - ww.start >= 3600000) windows.delete(kk);
  return w.n > max ? Math.ceil((w.start + ms - now) / 1000) : 0;
}
function peek(name, key, max, ms) {
  const w = windows.get(name + ':' + key);
  return w && Date.now() - w.start < ms && w.n >= max ? Math.ceil((w.start + ms - Date.now()) / 1000) : 0;
}
const LIMITS = {
  api: { max: Number(process.env.FREEBOOKS_RATE_API_PER_MIN) || 1200, ms: 60000 },
  badToken: { max: 20, ms: 10 * 60000 },
  setup: { max: 10, ms: 15 * 60000 },
};
function tooMany(res, wait, msg) {
  res.setHeader('Retry-After', String(wait));
  return res.status(429).json({ ok: false, error: { code: 'RATE_LIMITED', message: msg || `Too many requests. Wait ${wait} seconds.` } });
}
/** The general API budget, after sign-in decided who is calling. */
function apiRate(req, res, next) {
  if (!req.path.startsWith('/api/')) return next();
  const wait = hit('api', req.fbUser || req.ip, LIMITS.api.max, LIMITS.api.ms);
  return wait ? tooMany(res, wait) : next();
}
const badTokenWait = (ip) => peek('badToken', ip, LIMITS.badToken.max, LIMITS.badToken.ms);
const badToken = (ip) => hit('badToken', ip, LIMITS.badToken.max, LIMITS.badToken.ms);
const setupTry = (ip) => hit('setup', ip, LIMITS.setup.max, LIMITS.setup.ms);

module.exports = { jsonBody, apiRate, badTokenWait, badToken, setupTry, tooMany, FILE_ACTIONS, _reset: () => windows.clear() };
