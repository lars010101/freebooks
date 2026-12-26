'use strict';
/**
 * freeBooks — sign-in pages (docs/sign-in-spec.md §3, §9): Sign in, Create
 * the owner account (first run), Change password. Plain forms posted to the
 * server; no scripts needed.
 */
const { t, tn, current: currentLang } = require('../i18n');   // #333
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="${currentLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · freeBooks</title>
<link rel="stylesheet" href="/public/common.css">
<style>
  body { display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; background:var(--bg); }
  .si-card { width:100%; max-width:360px; margin:16px; padding:28px 28px 24px; background:var(--surface); border:1px solid var(--border); border-radius:6px; }
  .si-card h1 { font-size:1.25rem; margin:0 0 4px; }
  .si-card .si-sub { color:var(--text-muted); font-size:0.8125rem; margin:0 0 18px; }
  .si-card label { display:block; font-weight:600; font-size:0.8125rem; color:var(--text-muted); margin:12px 0 4px; }
  .si-card input { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid var(--border); border-radius:4px; font:inherit; font-size:0.875rem; background:var(--surface); color:var(--text); }
  .si-card .btn-primary { width:100%; margin-top:20px; height:36px; }
  .si-err { margin-top:14px; padding:8px 10px; border-radius:4px; background:var(--danger-bg); color:var(--danger); font-size:0.8125rem; }
  .si-note { margin-top:14px; color:var(--text-muted); font-size:0.75rem; }
</style>
<script>try { var t = localStorage.getItem('fb-theme'); if (t) document.documentElement.setAttribute('data-theme', t); } catch (e) {}</script>
</head><body><div class="si-card">${body}</div></body></html>`;
}

function loginPage({ next = '/', error = '', email = '' } = {}) {
  return shell(t('Sign in'), `
  <h1>📒 freeBooks</h1><p class="si-sub">${t('Sign in to continue.')}</p>
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${esc(next)}">
    <label for="email">${t('Email')}</label><input id="email" name="email" type="email" autocomplete="username" value="${esc(email)}" required ${email ? '' : 'autofocus'}>
    <label for="password">${t('Password')}</label><input id="password" name="password" type="password" autocomplete="current-password" required ${email ? 'autofocus' : ''}>
    <button class="btn-primary" type="submit">${t('Sign in')}</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note">${t('Forgot your password? Another owner can set a new one in Settings → Access. The owner can reset theirs on the computer freeBooks runs on: stop freeBooks, then run')} <code>node api/src/index.js --reset-password you@example.com</code></p>`);
}

function setupPage({ email = '', error = '', needCode = false } = {}) {
  return shell(t('Create the owner account'), `
  <h1>${t('Create the owner account')}</h1><p class="si-sub">${t('This account can do everything, in every company. You can add other people later in Settings → Access.')}</p>
  <form method="post" action="/setup">
    <label for="email">${t('Email')}</label><input id="email" name="email" type="email" autocomplete="username" value="${esc(email)}" required>
    <label for="password">${t('Password')}</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="10" required autofocus>
    <label for="password2">${t('Password again')}</label><input id="password2" name="password2" type="password" autocomplete="new-password" minlength="10" required>
    ${needCode ? `<label for="code">${t('Setup code')}</label><input id="code" name="code" autocomplete="off" required>
    <p class="si-note">${t('You\'re not on the computer freeBooks runs on, so it asks for the setup code it printed in its terminal or log when it started.')}</p>` : ''}
    <button class="btn-primary" type="submit">${t('Create account and sign in')}</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note">${t('At least 10 characters. A phrase of a few words is easy to remember and hard to guess.')}</p>`);
}

function changePasswordPage({ error = '', forced = false, done = false } = {}) {
  return shell(t('Change password'), `
  <h1>${t('Change password')}</h1><p class="si-sub">${forced ? t('Choose your own password before you continue.') : t('Other browsers signed in as you will be signed out.')}</p>
  <form method="post" action="/change-password">
    ${forced ? '' : '<label for="current">' + t('Current password') + '</label><input id="current" name="current" type="password" autocomplete="current-password" required autofocus>'}
    <label for="password">${t('New password')}</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="10" required ${forced ? 'autofocus' : ''}>
    <label for="password2">${t('New password again')}</label><input id="password2" name="password2" type="password" autocomplete="new-password" minlength="10" required>
    <button class="btn-primary" type="submit">${t('Change password')}</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
    ${done ? '<div class="si-note">' + t('Password changed.') + '</div>' : ''}
  </form>
  ${forced ? '' : '<p class="si-note"><a href="/">' + t('Back to freeBooks') + '</a></p>'}`);
}

// ── Two-step sign-in (#349) ─────────────────────────────────────────────────
function codePage({ next = '/', error = '' } = {}) {
  return shell(t('Two-step sign-in'), `
  <h1>${t('Two-step sign-in')}</h1><p class="si-sub">${t('Type the 6-digit code from your authenticator app.')}</p>
  <form method="post" action="/login/code">
    <input type="hidden" name="next" value="${esc(next)}">
    <label for="code">${t('Code')}</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus>
    <button class="btn-primary" type="submit">${t('Sign in')}</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note">${t('Lost your phone? Type one of your recovery codes instead, or ask an owner to turn off two-step for you in Settings → Access.')}</p>`);
}

function twoStepSetupPage({ secret, qr, error = '' }) {
  const key = String(secret).replace(/(.{4})/g, '$1 ').trim();
  return shell(t('Set up two-step sign-in'), `
  <h1>${t('Set up two-step sign-in')}</h1><p class="si-sub">${t('After your password, freeBooks will also ask for a code from an authenticator app on your phone.')}</p>
  <p class="si-note" style="margin-top:0">${t('1. In the app (Google Authenticator, Microsoft Authenticator, 1Password …), add an account and scan this code:')}</p>
  <div style="width:180px;margin:8px auto;background:#fff;padding:4px;border-radius:4px">${qr}</div>
  <p class="si-note">${t('Can’t scan? Type this key instead:')} <code style="user-select:all">${esc(key)}</code></p>
  <form method="post" action="/two-step">
    <input type="hidden" name="do" value="confirm">
    <label for="code">${t('2. The 6-digit code the app shows')}</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus>
    <button class="btn-primary" type="submit">${t('Turn on two-step sign-in')}</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note"><a href="/">${t('Not now')}</a></p>`);
}

function recoveryCodesPage({ codes }) {
  return shell(t('Recovery codes'), `
  <h1>${t('Two-step sign-in is on')}</h1><p class="si-sub">${t('Save these recovery codes somewhere safe, away from your phone. Each one signs you in once if you lose the app. They aren’t shown again.')}</p>
  <pre style="font-size:0.9375rem;line-height:1.7;text-align:center;padding:10px;border:1px solid var(--border);border-radius:4px;user-select:all;margin:0">${codes.map(esc).join('\n')}</pre>
  <p class="si-note">${t('Other browsers signed in as you were signed out.')}</p>
  <a class="btn-primary" href="/" style="display:flex;align-items:center;justify-content:center;text-decoration:none">${t('I’ve saved them')}</a>`);
}

function twoStepOnPage({ left = 0, error = '' } = {}) {
  return shell(t('Two-step sign-in'), `
  <h1>${t('Two-step sign-in is on')}</h1><p class="si-sub">${t('You sign in with your password and a code from your authenticator app.')} ${left < 3 ? tn('{n} recovery code left: turn two-step off and on again for new ones.|{n} recovery codes left: turn two-step off and on again for new ones.', left) : tn('{n} recovery code left.|{n} recovery codes left.', left)}</p>
  <form method="post" action="/two-step">
    <input type="hidden" name="do" value="off">
    <label for="password">${t('Password, to turn it off')}</label><input id="password" name="password" type="password" autocomplete="current-password" required>
    <button class="btn-primary" type="submit">${t('Turn off two-step sign-in')}</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note"><a href="/">${t('Back to freeBooks')}</a></p>`);
}

module.exports = { loginPage, setupPage, changePasswordPage, codePage, twoStepSetupPage, recoveryCodesPage, twoStepOnPage };
