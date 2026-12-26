'use strict';
/**
 * freeBooks — "a new version is available" (#331, 2026-12-11).
 *
 * Once a day the public GitHub feed of the freeBooks repository is read: the
 * version tags (vX.Y.Z — the release process tags every release, README
 * "Releasing") and, when a GitHub release exists for the newest one, its
 * notes. Nothing is sent but a plain request for those public lists (no
 * company, user or usage data). When the newest version is above the one
 * running, every company gets one bell notification per version, and
 * the notice says how to update and links to what changed.
 *
 *   FREEBOOKS_UPDATE_CHECK=off   turn it off
 *   FREEBOOKS_UPDATE_REPO        owner/name (default lars010101/freebooks)
 *   FREEBOOKS_UPDATE_API         API base (default https://api.github.com; tests)
 */
const { te } = require('./i18n');   // #333: messages in the reader's language
const { query } = require('./db');

const SCAN_MS = parseInt(process.env.FREEBOOKS_UPDATE_SCAN_MS || (24 * 60 * 60 * 1000), 10);
const CURRENT = require('../../package.json').version;

let state = { checkedAt: null, latest: null, notes: null, url: null, error: null };

function enabled() { return String(process.env.FREEBOOKS_UPDATE_CHECK || '').toLowerCase() !== 'off'; }
function repo() { return process.env.FREEBOOKS_UPDATE_REPO || 'lars010101/freebooks'; }
function apiBase() { return (process.env.FREEBOOKS_UPDATE_API || 'https://api.github.com').replace(/\/$/, ''); }

function parse(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [+m[1], +m[2], +m[3]] : null;
}
function newer(a, b) {           // is version a above version b?
  const x = parse(a), y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] > y[i]; }
  return false;
}

async function getJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'freebooks-update-check' }, signal: ctl.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw te('HTTP {status}', { status: r.status });
    return await r.json();
  } finally { clearTimeout(t); }
}

async function checkForUpdate() {
  if (!enabled()) return status();
  try {
    const tags = await getJson(`${apiBase()}/repos/${repo()}/tags?per_page=100`) || [];
    const versions = tags.map((t) => t && t.name).filter((n) => parse(n));
    versions.sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
    const latest = versions[0] ? versions[0].replace(/^v/, '') : null;
    let notes = null;
    let url = latest ? `https://github.com/${repo()}/releases/tag/v${latest}` : null;
    if (latest) {
      const rel = await getJson(`${apiBase()}/repos/${repo()}/releases/tags/v${latest}`);
      if (rel) { notes = rel.body || null; url = rel.html_url || url; }
      else url = `https://github.com/${repo()}/compare/v${CURRENT}...v${latest}`;
    }
    state = { checkedAt: new Date().toISOString(), latest, notes, url, error: null };
  } catch (e) {
    state = { ...state, checkedAt: new Date().toISOString(), error: String((e && e.message) || e) };
  }
  return status();
}

function status() {
  return {
    enabled: enabled(), current: CURRENT, latest: state.latest, available: !!(state.latest && newer(state.latest, CURRENT)),
    notes: state.notes, url: state.url, checkedAt: state.checkedAt, error: state.error,
  };
}

/** Scheduler job: check, and tell every company once per new version. */
async function runUpdateCheck() {
  if (!enabled()) return 0;
  const s = await checkForUpdate();
  if (!s.available) return 0;
  const { raiseNotification, nt } = require('./notifications');
  let n = 0;
  for (const c of await query(`SELECT DISTINCT company_id FROM companies`)) {
    const done = await query(`SELECT 1 FROM notifications WHERE company_id = @cid AND issue_key = @k LIMIT 1`, { cid: c.company_id, k: `update:${s.latest}` });
    if (done.length) continue;   // once per version, even after it's been read
    if (await raiseNotification(c.company_id, 'update',
      nt('freeBooks {latest} is available (you have {current}). To update: run the install script again, or docker pull ghcr.io/lars010101/freebooks:latest, or git pull and restart. Your database is backed up first.', { latest: s.latest, current: CURRENT }),
      `update:${s.latest}`, s.url || null)) n++;
  }
  return n;
}

module.exports = { runUpdateCheck, checkForUpdate, status, newer, SCAN_MS };
