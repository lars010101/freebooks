'use strict';
/**
 * freeBooks — sign-in pages (docs/sign-in-spec.md §3, §9): Sign in, Create
 * the owner account (first run), Change password. Plain forms posted to the
 * server; no scripts needed.
 */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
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
  return shell('Sign in', `
  <h1>📒 freeBooks</h1><p class="si-sub">Sign in to continue.</p>
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${esc(next)}">
    <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" value="${esc(email)}" required ${email ? '' : 'autofocus'}>
    <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required ${email ? 'autofocus' : ''}>
    <button class="btn-primary" type="submit">Sign in</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note">Forgot your password? Another owner can set a new one in Settings → Access. The owner can reset theirs on the computer freeBooks runs on: stop freeBooks, then run <code>node api/src/index.js --reset-password you@example.com</code></p>`);
}

function setupPage({ email = '', error = '', needCode = false } = {}) {
  return shell('Create the owner account', `
  <h1>Create the owner account</h1><p class="si-sub">This account can do everything, in every company. You can add other people later in Settings → Access.</p>
  <form method="post" action="/setup">
    <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" value="${esc(email)}" required>
    <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="10" required autofocus>
    <label for="password2">Password again</label><input id="password2" name="password2" type="password" autocomplete="new-password" minlength="10" required>
    ${needCode ? `<label for="code">Setup code</label><input id="code" name="code" autocomplete="off" required>
    <p class="si-note">You're not on the computer freeBooks runs on, so it asks for the setup code it printed in its terminal or log when it started.</p>` : ''}
    <button class="btn-primary" type="submit">Create account and sign in</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
  </form>
  <p class="si-note">At least 10 characters. A phrase of a few words is easy to remember and hard to guess.</p>`);
}

function changePasswordPage({ error = '', forced = false, done = false } = {}) {
  return shell('Change password', `
  <h1>Change password</h1><p class="si-sub">${forced ? 'Choose your own password before you continue.' : 'Other browsers signed in as you will be signed out.'}</p>
  <form method="post" action="/change-password">
    ${forced ? '' : '<label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required autofocus>'}
    <label for="password">New password</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="10" required ${forced ? 'autofocus' : ''}>
    <label for="password2">New password again</label><input id="password2" name="password2" type="password" autocomplete="new-password" minlength="10" required>
    <button class="btn-primary" type="submit">Change password</button>
    ${error ? `<div class="si-err">${esc(error)}</div>` : ''}
    ${done ? '<div class="si-note">Password changed.</div>' : ''}
  </form>
  ${forced ? '' : '<p class="si-note"><a href="/">Back to freeBooks</a></p>'}`);
}

module.exports = { loginPage, setupPage, changePasswordPage };
